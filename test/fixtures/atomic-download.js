// Integration checks for atomic path downloads, including failed attempts.
// Use a private directory so every check can also detect leaked temporary files.

var assert = require('assert');
var fs = require('fs');
var Path = require('path');
var os = require('os');
var http = require('http');
var zlib = require('zlib');
var PassThrough = require('stream').PassThrough;
var PixlRequest = require('../..');

var directory = fs.mkdtempSync( Path.join(os.tmpdir(), 'pixl-request-atomic-') );
var destination = Path.join(directory, 'download.txt');
var original = 'Original destination';
var replacement = 'Complete replacement';
var attempts = {};
var base_url;

var server = http.createServer( function(req, resp) {
	var route = req.url;
	attempts[route] = (attempts[route] || 0) + 1;
	
	// Chain an HTTP retry, a redirect, and a partial transfer retry.  Every
	// attempt must leave the destination intact until the last one succeeds.
	if ((route == '/chain') && (attempts[route] == 1)) {
		resp.writeHead(503);
		return resp.end('Try again');
	}
	if (route == '/chain') {
		resp.writeHead(302, { Location: base_url + '/partial' });
		return resp.end();
	}
	if ((route == '/partial') && (attempts[route] == 1)) {
		resp.writeHead(200, { 'Content-Length': 1000 });
		resp.write('Incomplete data');
		return setTimeout( function() { resp.destroy(); }, 30 );
	}
	if (route == '/bad-gzip') {
		resp.writeHead(200, { 'Content-Encoding': 'gzip' });
		return resp.end('Invalid compressed data');
	}
	if (route == '/gzip') {
		resp.writeHead(200, { 'Content-Encoding': 'gzip' });
		return resp.end(zlib.gzipSync(replacement));
	}
	if (route == '/http-error') {
		resp.writeHead(404);
		return resp.end('Missing');
	}
	if (route == '/stall') {
		resp.writeHead(200);
		return resp.write('Incomplete data');
	}
	if (route == '/empty') return resp.end();
	
	// Separate chunks let progress handlers inspect the destination mid-transfer.
	resp.write(replacement.slice(0, 8));
	setTimeout( function() { resp.end(replacement.slice(8)); }, 30 );
} );

var reset = function() {
	assert.deepStrictEqual(fs.readdirSync(directory), ['download.txt'], 'No temporary files remain');
	fs.writeFileSync(destination, original);
};

var check_original = function() {
	assert.strictEqual(fs.readFileSync(destination, 'utf8'), original, 'Destination stays intact during download');
};

var expect_failure = async function(request, route, options) {
	await assert.rejects( request.get(base_url + route, Object.assign({ download: destination, atomic: true }, options)) );
	check_original();
	reset();
};

var run = async function() {
	var request = new PixlRequest();
	fs.writeFileSync(destination, original);
	
	// Any truthy value enables atomic downloads, and the callback sees the final file.
	await new Promise( function(resolve, reject) {
		request.get( base_url + '/success', {
			download: destination,
			atomic: 'yes',
			progress: check_original,
			preflight: function(err, resp, stream) {
				assert.strictEqual(Path.dirname(stream.path), directory, 'Temporary file shares destination directory');
				assert.notStrictEqual(stream.path, destination, 'Download uses a temporary path');
				resp.pipe(stream);
			}
		}, function(err, resp, stream) {
			if (err) return reject(err);
			assert.strictEqual(fs.readFileSync(destination, 'utf8'), replacement);
			assert.ok(stream.closed, 'File is closed before callback');
			resolve();
		} );
	} );
	reset();
	
	var result = await request.get( base_url + '/chain', {
		download: destination,
		atomic: true,
		retries: 2,
		follow: 1,
		progress: check_original
	} );
	assert.strictEqual(fs.readFileSync(destination, 'utf8'), replacement);
	assert.strictEqual(result.perf.metrics().counters.retries, 2);
	assert.strictEqual(result.perf.metrics().counters.redirects, 1);
	reset();
	
	// Compression is handled before the final file is replaced.
	await request.get(base_url + '/gzip', { download: destination, atomic: true });
	assert.strictEqual(fs.readFileSync(destination, 'utf8'), replacement);
	reset();
	
	await expect_failure(request, '/bad-gzip');
	await expect_failure(request, '/stall', { idleTimeout: 20, retries: 1 });
	request.setAutoError(true);
	await expect_failure(request, '/http-error');
	request.setAutoError(false);
	
	// Abort after a response chunk arrives, while the temporary file is open.
	var controller = new AbortController();
	await expect_failure(request, '/stall', {
		signal: controller.signal,
		idleTimeout: 20,
		progress: function() { controller.abort(); }
	});
	
	// A rename error must propagate and remove the completed temporary file.
	fs.unlinkSync(destination);
	fs.mkdirSync(destination);
	await assert.rejects(request.get(base_url + '/success', { download: destination, atomic: true }));
	assert.ok(fs.statSync(destination).isDirectory(), 'Failed rename preserves destination');
	fs.rmdirSync(destination);
	fs.writeFileSync(destination, original);
	reset();
	
	// Opening a temporary file can fail before any bytes are written.
	await assert.rejects(request.get(base_url + '/success', { download: Path.join(destination, 'missing.txt'), atomic: true }));
	check_original();
	reset();
	
	// New destinations and empty responses also go through the rename path.
	fs.unlinkSync(destination);
	await request.get(base_url + '/success', {
		download: destination,
		atomic: 1,
		progress: function() { assert.ok(!fs.existsSync(destination), 'Destination is absent until completion'); }
	});
	assert.strictEqual(fs.readFileSync(destination, 'utf8'), replacement);
	reset();
	await request.get(base_url + '/empty', { download: destination, atomic: true });
	assert.strictEqual(fs.readFileSync(destination).length, 0);
	reset();
	
	// Falsy values retain direct writing, while caller-owned streams ignore atomic.
	await request.get(base_url + '/success', {
		download: destination,
		atomic: false,
		preflight: function(err, resp, stream) {
			assert.strictEqual(stream.path, destination);
			resp.pipe(stream);
		}
	});
	reset();
	var stream = new PassThrough();
	var chunks = [];
	stream.on('data', function(chunk) { chunks.push(chunk); });
	await request.get(base_url + '/success', { download: stream, atomic: true });
	assert.strictEqual(Buffer.concat(chunks).toString(), replacement);
	reset();
};

server.listen(0, '127.0.0.1', function() {
	base_url = 'http://127.0.0.1:' + server.address().port;
	run().catch( function(err) {
		console.error(err.stack || err);
		process.exitCode = 1;
	} ).finally( function() {
		server.close();
		fs.rmSync(directory, { recursive: true, force: true });
	} );
} );
