// Very simple HTTP request library for Node.js
// Copyright (c) 2015 - 2024 Joseph Huckaby
// Released under the MIT License

const fs = require('fs');
const Path = require('path');
const http = require('http');
const https = require('https');
const querystring = require('querystring');
const zlib = require('zlib');
const net = require("net");
const { urlToHttpOptions } = require('url');

const FormData = require('form-data');
const XML = require('pixl-xml');
const Class = require('class-plus');
const Perf = require('pixl-perf');
const ACL = require('pixl-acl');
const Tools = require('pixl-tools');
const ErrNo = require('errno');
const { ProxyAgent } = require('proxy-agent');

// sniff for Brotli compression support, as it was added in Node v10.16
const hasBrotli = !!zlib.BrotliCompress;
const pixlAgent = "PixlRequest " + require('./package.json').version;

// sniff for proxy
const userProxyEnv = (process.env.http_proxy || process.env.https_proxy || process.env.all_proxy || process.env.HTTP_PROXY || process.env.HTTPS_PROXY || process.env.ALL_PROXY);

var dns_cache = {};
var http_common = require('_http_common');
var checkIsHttpToken = http_common._checkIsHttpToken;
var checkInvalidHeaderChar = http_common._checkInvalidHeaderChar;

module.exports = Class({
	
	__asyncify: {
		json: ['resp', 'data', 'perf'],
		xml: ['resp', 'data', 'perf'],
		get: ['resp', 'data', 'perf'],
		head: ['resp', 'data', 'perf'],
		post: ['resp', 'data', 'perf'],
		put: ['resp', 'data', 'perf'],
		delete: ['resp', 'data', 'perf'],
		request: ['resp', 'data', 'perf']
	},
	
	defaultHeaders: null,
	defaultOptions: null,
	
	// default TTFB timeout of 30 seconds
	defaultTimeout: 30000,
	defaultConnectTimeout: 10000,
	defaultIdleTimeout: 30000,
	
	// do not follow redirects by default
	defaultFollow: false,
	followMatch: /^(301|302|307|308)$/,
	
	// do not cache DNS by default (TTL 0s)
	dnsTTL: 0,
	
	// http code success match for json/xml wrappers
	successMatch: /^2\d\d$/,
	
	// automatically decompress gzip/inflate compression on response
	autoDecompress: true,
	
	// generate errors if response code doesn't match successMatch
	autoError: false,
	
	// use pooled http/https agents for keep-alive connections
	autoAgent: false,
	
	// use proxy agent when specific env vars are present
	proxyAgent: false,
	
	// optional retries for certain kinds of transient network errors
	defaultRetries: false,
	defaultRetryDelay: 0,
	defaultRetryDelayMax: 30000,
	retryMatch: /^(408|425|429|500|502|503|504)$/,
	
	// automatically include Content-Length header where applicable
	// disable if you want chunked transfer encoding
	autoContentLength: true
	
},
class Request {
	
	constructor(useragent) {
		// class constructor
		this.defaultOptions = {};
		this.defaultHeaders = {
			'Accept-Encoding': hasBrotli ? "gzip, deflate, br" : "gzip, deflate"
		};
		this.setUserAgent( useragent || pixlAgent );
	}
	
	setOptions(options) {
		// replace the default options for all future requests
		this.defaultOptions = options || {};
	}
	
	setHeader(name, value) {
		// override or add a default header
		this.defaultHeaders[name] = value;
	}
	
	setUserAgent(useragent) {
		// override the default user agent string
		this.setHeader('User-Agent', useragent);
	}
	
	setTimeout(timeout) {
		// override the default first-byte timeout (milliseconds)
		this.defaultTimeout = timeout;
	}
	setConnectTimeout(timeout) {
		// override the default connect timeout (DNS + socket connect, milliseconds)
		this.defaultConnectTimeout = timeout;
	}
	setIdleTimeout(timeout) {
		// override the default socket idle timeout (milliseconds)
		this.defaultIdleTimeout = timeout;
	}
	
	setFollow(follow) {
		// override the default follow setting (boolean or int)
		// specify integer to set limit of max redirects to allow
		this.defaultFollow = follow;
	}
	
	setRetries(retries) {
		// override the default retry setting (boolean or int)
		// specify integer to set limit of max retries to allow
		this.defaultRetries = retries;
	}
	setRetryMatch(regexp) {
		// override the HTTP response codes that trigger retries
		this.retryMatch = regexp;
	}
	setRetryDelay(delay) {
		// override the default retry delay (ms)
		this.defaultRetryDelay = delay;
	}
	setRetryDelayMax(delay) {
		// override the default retry delay maximum (ms)
		this.defaultRetryDelayMax = delay;
	}
	
	setDNSCache(ttl) {
		// set a DNS cache TTL (seconds) or 0 to disable
		this.dnsTTL = ttl;
	}
	
	flushDNSCache() {
		// remove all IPs from the internal DNS cache
		dns_cache = {};
	}
	
	setSuccessMatch(regexp) {
		// set success match for http code (json/xml wrappers)
		this.successMatch = regexp;
	}
	
	setAutoDecompress(enabled) {
		// set auto decompress (boolean: enabled/disabled)
		this.autoDecompress = enabled;
	}
	
	setAutoError(enabled) {
		// set auto error mode (based on successMatch)
		this.autoError = enabled;
	}
	
	setKeepAlive(enabled, opts) {
		// set auto agent mode
		if (enabled && !this.autoAgent) {
			if (!opts) opts = { keepAlive: true };
			this.autoAgent = {
				http: new http.Agent(opts),
				https: new https.Agent(opts)
			};
		}
		else if (!enabled && this.autoAgent) {
			this.autoAgent.http.destroy();
			this.autoAgent.https.destroy();
			this.autoAgent = false;
		}
	}
	
	setAutoContentLength(enabled) {
		// automatically include Content-Length, or not
		this.autoContentLength = enabled;
	}
	
	setBlacklist(ips) {
		// blacklist certain IPs or ranges
		if (!ips) { delete this.blacklist; return; }
		this.blacklist = new ACL(ips);
	}
	
	setWhitelist(ips) {
		// whitelist certain IPs or ranges
		if (!ips) { delete this.whitelist; return; }
		this.whitelist = new ACL(ips);
	}
	
	json(url, data, options, callback) {
		// convenience method: get or post json, get json back
		var self = this;
		
		if (!callback) {
			// support 3-arg calling convention
			callback = options;
			options = {};
		}
		
		var method = '';
		if (data) {
			method = 'post';
			options.json = true;
			options.data = data;
		}
		else {
			method = 'get';
		}
		
		this[method]( url, options, function(err, res, data, perf) {
			// got response, check for dns/tcp error
			if (err) return callback( err, null, null, perf );
			
			// check for http error code
			if (self.autoError && !res.statusCode.toString().match(self.successMatch)) {
				err = new Error( "HTTP " + res.statusCode + " " + res.statusMessage + ": " + url );
				err.code = res.statusCode;
				err.headers = res.headers;
				err.url = url;
				return callback( err, res, data, perf );
			}
			
			// parse json in response
			var json = null;
			try { json = Tools.sjson.parse( data.toString() ); }
			catch (err) {
				return callback( err, res, data, perf );
			}
			
			// all good, send json object back
			callback( null, res, json, perf );
		} );
	}
	
	xml(url, data, options, callback) {
		// convenience method: get or post xml, get xml back
		var self = this;
		
		if (!callback) {
			// support 3-arg calling convention
			callback = options;
			options = {};
		}
		
		var method = '';
		if (data) {
			method = 'post';
			options.xml = true;
			options.data = data;
		}
		else {
			method = 'get';
		}
		
		this[method]( url, options, function(err, res, data, perf) {
			// got response, check for dns/tcp error
			if (err) return callback( err, null, null, perf );
			
			// check for http error code
			if (self.autoError && !res.statusCode.toString().match(self.successMatch)) {
				err = new Error( "HTTP " + res.statusCode + " " + res.statusMessage + ": " + url );
				err.code = res.statusCode;
				err.headers = res.headers;
				err.url = url;
				return callback( err, res, data, perf );
			}
			
			// parse xml in response
			var xml = null;
			try { xml = XML.parse( data.toString() ); }
			catch (err) {
				return callback( err, res, data, perf );
			}
			
			// all good, send xml object back
			callback( null, res, xml, perf );
		} );
	}
	
	get(url, options, callback) {
		// perform HTTP GET
		// callback will receive: err, res, data
		if (!callback) {
			// support two-argument calling convention: url and callback
			callback = options;
			options = {};
		}
		if (!options) options = {};
		if (!options.method) options.method = 'GET';
		this.request( url, options, callback );
	}
	
	head(url, options, callback) {
		// perform HTTP HEAD
		// callback will receive: err, res, data
		if (!callback) {
			// support two-argument calling convention: url and callback
			callback = options;
			options = {};
		}
		if (!options) options = {};
		if (!options.method) options.method = 'HEAD';
		this.request( url, options, callback );
	}
	
	post(url, options, callback) {
		// perform HTTP POST, raw data or key/value pairs
		// callback will receive: err, res, data
		var key;
		if (!options) options = {};
		if (!options.headers) options.headers = {};
		if (!options.data) {
			if (options.files) options.data = {};
			else options.data = '';
		}
		
		if (!options.method) options.method = 'POST';
		
		if (!options.data) {
			// non-data post (or custom method)
			delete options.data;
			return this.request( url, options, callback );
		}
		
		// see if we have a buffer, string or other
		var is_buffer = (options.data instanceof Buffer);
		var is_string = (typeof(options.data) == 'string');
		
		// if string, convert to buffer so content length is correct (unicode)
		if (is_string) {
			// support Node v0.12 and up
			options.data = Buffer.from(options.data);
			is_buffer = true;
			is_string = false;
		}
		
		if ((typeof(options.data) == 'object') && !is_buffer) {
			// serialize data into key/value pairs
			
			// allow URL to include data e.g. [data: Key: Value]
			url = url.replace(/\s*\[data\:\s*([\w\-]+)\:\s*([^\]]+)\]/ig, function(m_all, m_g1, m_g2) {
				if (m_g2.match(/^\-?\d+$/)) m_g2 = parseInt(m_g2);
				else if (m_g2.match(/^\-?\d+\.\d+$/)) m_g2 = parseFloat(m_g2);
				else if (m_g2.match(/^true$/)) m_g2 = true;
				else if (m_g2.match(/^false$/)) m_g2 = false;
				options.data[ m_g1 ] = m_g2;
				return '';
			}).trim();
			
			if (options.json) {
				// JSON REST
				options.data = JSON.stringify(options.data) + "\n";
				options.headers['Content-Type'] = 'application/json';
				delete options.json;
			}
			else if (options.xml) {
				// XML REST
				options.data = XML.stringify(options.data, options.xmlRootNode || 'Request') + "\n";
				options.headers['Content-Type'] = 'text/xml';
				delete options.xml;
				delete options.xmlRootNode;
			}
			else if (options.files || options.multipart) {
				// use FormData
				var form = new FormData();
				
				// POST params (strings or Buffers)
				for (key in options.data) {
					form.append(key, options.data[key]);
				}
				
				// file uploads
				if (options.files) {
					for (key in options.files) {
						var file = options.files[key];
						if (typeof(file) == 'string') {
							// simple file path, convert to readable stream
							form.append( key, fs.createReadStream(file) );
						}
						else if (Array.isArray(file)) {
							// array of [file path or stream or buffer, filename]
							var file_data = file[0];
							if (typeof(file_data) == 'string') file_data = fs.createReadStream(file_data);
							
							form.append( key, file_data, {
								filename: file[1]
							} );
						}
						else {
							// assume user knows what (s)he is doing (should be stream or buffer)
							form.append( key, file );
						}
					} // foreach file
					delete options.files;
				} // files
				
				options.data = form;
			} // multipart
			else {
				// form urlencoded
				options.data = Buffer.from( querystring.stringify(options.data) );
				options.headers['Content-Type'] = 'application/x-www-form-urlencoded';
			}
		} // serialize data
		
		this.request( url, options, callback );
	}
	
	put(url, options, callback) {
		// perform HTTP PUT
		// callback will receive: err, res, data
		if (!callback) {
			// support two-argument calling convention: url and callback
			callback = options;
			options = {};
		}
		if (!options) options = {};
		if (!options.method) options.method = 'PUT';
		this.post( url, options, callback );
	}
	
	delete(url, options, callback) {
		// perform HTTP DELETE
		// callback will receive: err, res, data
		if (!callback) {
			// support two-argument calling convention: url and callback
			callback = options;
			options = {};
		}
		if (!options) options = {};
		if (!options.method) options.method = 'DELETE';
		this.post( url, options, callback );
	}
	
	request(url, options, callback) {
		// low-level request sender
		// callback will receive: err, res, data, perf
		var self = this;
		var callback_fired = false;
		var timer = null;
		var connect_timer = null;
		var upload_timer = null;
		var socket = null;
		var req = null;
		var key;
		var clearUploadMonitor = function() {};
		var clearConnectTimer = function() {
			if (connect_timer) { clearTimeout(connect_timer); connect_timer = null; }
		};
		var clearTimers = function() {
			if (timer) { clearTimeout(timer); timer = null; }
			clearConnectTimer();
			clearUploadMonitor();
		};
		
		// Apply default options
		options = { ...this.defaultOptions, ...(options || {}) };
		
		// detect need for proxy agent on first request
		if (!this.proxyAgent && userProxyEnv) {
			var proxyOpts = {};
			if (this.autoAgent) {
				// use our global keep-alive agents for proxy
				proxyOpts.httpAgent = this.autoAgent.http;
				proxyOpts.httpsAgent = this.autoAgent.https;
			}
			this.proxyAgent = new ProxyAgent(proxyOpts);
		}
		
		// setup perf
		var perf = new Perf();
		perf.begin();
		
		// import previous perf (from retry or redirect)
		var old_perf = options.perf || null;
		delete options.perf;
		
		// default headers
		if (!options.headers) options.headers = {};
		for (key in this.defaultHeaders) {
			if (!(key in options.headers)) {
				options.headers[key] = this.defaultHeaders[key];
			}
		}
		
		// allow URL to include headers e.g. [header: Cookie: foo=bar]
		url = url.replace(/\s*\[header\:\s*([\w\-]+)\:\s*([^\]]+)\]/ig, function(m_all, m_g1, m_g2) {
			options.headers[ m_g1 ] = m_g2;
			return '';
		}).trim();
		
		// Parse using the standards-based WHATWG URL API, then convert the result
		// into the option fields expected by Node's http.request() API.  Both steps
		// can throw for malformed URLs, so report these through the normal callback.
		var parts = null;
		try { parts = urlToHttpOptions( new URL(url) ); }
		catch (err) { return callback(err); }
		if (!options.protocol) options.protocol = parts.protocol;
		
		// standardize on `hostname` instead of `host`
		// (one is an alias to the other, as per http.request docs)
		if (options.host && !options.hostname) {
			options.hostname = options.host;
			delete options.host;
		}
		if (options.hostname && options.port && !options.path) {
			// user likely wants a proxy request, so put full URL as `path` param
			options.path = url;
		}
		if (!options.hostname) options.hostname = parts.hostname;
		if (!options.port) options.port = parts.port || ((parts.protocol == 'https:') ? 443 : 80);
		if (!options.path) options.path = parts.path;
		if (!options.auth && parts.auth) options.auth = parts.auth;
		
		// check acls early if URL points directly at IP address
		if (net.isIP(options.hostname)) {
			if (this.whitelist && !this.whitelist.check(options.hostname)) {
				return callback( new Error("IP is not whitelisted: " + options.hostname) );
			}
			if (this.blacklist && this.blacklist.check(options.hostname)) {
				return callback( new Error("IP is blacklisted: " + options.hostname) );
			}
		}
		
		// optionally use auto agents
		// if no agent is specified, use close connections
		if (this.proxyAgent) {
			options.agent = this.proxyAgent;
		}
		else if (this.autoAgent) {
			options.agent = (parts.protocol == 'https:') ? this.autoAgent.https : this.autoAgent.http;
		}
		else if (!('agent' in options)) {
			options.agent = false;
			options.keepAlive = false;
		}
		
		// possibly use dns cache
		if (this.dnsTTL && dns_cache[options.hostname]) {
			var now = (new Date()).getTime() / 1000;
			var obj = dns_cache[options.hostname];
			if (obj.expires > now) {
				// cache is still fresh, swap in IP and add 'Host' header
				options.headers['Host'] = options.hostname;
				options.hostname = obj.ip;
			}
			else {
				// cache object has expired
				delete dns_cache[options.hostname];
			}
		} // dns cache
		
		// prep post data
		var post_data = null;
		var is_form = false;
		
		if (('data' in options) && (options.data !== null)) {
			post_data = options.data;
			delete options.data;
			
			// support FormData and raw data
			if (post_data instanceof FormData) {
				// allow form-data to populate headers (multipart boundary, etc.)
				is_form = true;
				var form_headers = post_data.getHeaders();
				for (key in form_headers) {
					options.headers[key] = form_headers[key];
				}
			}
			else if (this.autoContentLength || (options.method != 'POST')) {
				// raw data (string or buffer), add content-Length
				if (typeof(post_data) == 'string') post_data = Buffer.from(post_data, 'utf8');
				options.headers['Content-Length'] = post_data.length;
			}
		}
		
		// handle socket timeouts
		var aborted = false;
		var timeout = this.defaultTimeout;
		if ('timeout' in options) {
			timeout = options.timeout;
			delete options.timeout;
		}
		var connectTimeout = this.defaultConnectTimeout;
		if ('connectTimeout' in options) {
			connectTimeout = options.connectTimeout;
			delete options.connectTimeout;
		}
		var idleTimeout = this.defaultIdleTimeout;
		if ('idleTimeout' in options) {
			idleTimeout = options.idleTimeout;
			delete options.idleTimeout;
		}
		
		// optionally follow redirects
		var follow = this.defaultFollow;
		if ('follow' in options) {
			follow = options.follow;
			delete options.follow;
		}
		if (is_form) follow = false; // multipart streams cannot be replayed
		
		// optionally retry errors
		var retries = this.defaultRetries;
		if ('retries' in options) {
			retries = options.retries;
			delete options.retries;
		}
		if (is_form) retries = false; // multipart streams cannot be replayed
		var retryDelay = this.defaultRetryDelay;
		if ('retryDelay' in options) {
			retryDelay = options.retryDelay;
			delete options.retryDelay;
		}
		var retryDelayMax = this.defaultRetryDelayMax;
		if ('retryDelayMax' in options) {
			retryDelayMax = options.retryDelayMax;
			delete options.retryDelayMax;
		}
		
		// optional progress events
		var progress = null;
		if ('progress' in options) {
			progress = options.progress;
			delete options.progress;
		}
		
		// stream mode
		var download = null;
		var download_target = null;
		var download_path = null;
		var atomic = options.atomic;
		var download_temp_path = null;
		var download_temp_owned = false;
		delete options.atomic;
		var download_owned = false;
		var download_finished = false;
		var download_finish_handler = null;
		var download_error_handler = null;
		var download_cleanup_started = false;
		var download_source = null;
		var download_decompressor = null;
		var pre_download = null;
		
		if ('download' in options) {
			download_target = options.download;
			if (typeof(download_target) == 'string') download_path = download_target;
			else download = download_target;
			delete options.download;
		}
		if ('preflight' in options) {
			// special callback to handle raw stream
			pre_download = options.preflight;
			delete options.preflight;
		}
		if ('pre_download' in options) {
			// legacy API, keep for compat
			pre_download = options.pre_download;
			delete options.pre_download;
		}
		
		// abort controller
		var signal = options.signal || null;
		delete options.signal;
		
		var cleanupDownloadTemp = function(callback) {
			// Only remove temporary files which this attempt successfully opened.
			// Exclusive creation protects existing files, even if a name collides.
			if (!download_temp_owned) return callback();
			fs.unlink( download_temp_path, function(err) {
				download_temp_owned = false;
				callback(err && (err.code != 'ENOENT') ? err : null);
			} );
		};
		
		var cleanupDownload = function(callback) {
			// Close any unfinished download stream before we report errors or retry.
			// This prevents leaked write streams and makes path downloads retry cleanly.
			if (!callback) callback = function() {};
			if (!download || download_finished || download_cleanup_started) return callback();

			download_cleanup_started = true;

			if (download_source) {
				try { download_source.unpipe(); }
				catch (err) {}
			}
			if (download_decompressor) {
				try { download_decompressor.unpipe(); }
				catch (err) {}
				if (download_decompressor.destroy) download_decompressor.destroy();
			}

			var stream = download;
			var cleanup_error_handler = null;

			// Destroying an fs.WriteStream with an async write still in flight can emit
			// ERR_STREAM_DESTROYED.  Keep a handler attached until close so this expected
			// cleanup error cannot escape as an uncaught exception.
			if (download_owned) {
				cleanup_error_handler = function() {};
				stream.on('error', cleanup_error_handler);
			}

			if (download_finish_handler) stream.removeListener('finish', download_finish_handler);
			if (download_error_handler) stream.removeListener('error', download_error_handler);

			var done = function() {
				if (cleanup_error_handler) stream.removeListener('error', cleanup_error_handler);
				download = null;
				cleanupDownloadTemp(callback);
			};

			if (!download_owned) return done();

			var wait_for_close = !stream.closed;
			if (wait_for_close) stream.once('close', done);
			if (stream.destroy) stream.destroy();
			else if (stream.end) stream.end();

			if (!wait_for_close) done();
		};

		var restoreOptions = function(nextFollow, nextRetries, nextRetryDelay) {
			// Restore caller-level options before redirecting or retrying.
			// For path downloads, this keeps the path string instead of the active stream.
			options.timeout = timeout;
			options.connectTimeout = connectTimeout;
			options.idleTimeout = idleTimeout;
			options.follow = nextFollow;
			options.download = download_target;
			options.atomic = atomic;
			options.preflight = pre_download;
			options.retries = nextRetries;
			options.retryDelay = nextRetryDelay;
			options.retryDelayMax = retryDelayMax;
			options.progress = progress;
			options.signal = signal;

			delete options.protocol;
			delete options.hostname;
			delete options.port;
			delete options.path;
			delete options.auth;

			if (post_data !== null) options.data = post_data;
		};

		var retryRequest = function(nextUrl, delay) {
			// Recurse after cleaning up the current attempt's download stream.
			callback_fired = true; // prevent firing twice
			cleanupDownload( function() {
				setTimeout( function() { self.request( nextUrl, options, callback ); }, delay );
			} );
		};

		var failRequest = function(err, res, data) {
			// Report an error only after any active download stream is closed.
			callback_fired = true;
			cleanupDownload( function() {
				callback( err, res || null, data || null, self.finishPerf(perf, old_perf) );
			} );
		};

		var createDownloadStream = function() {
			// Path downloads get a brand new write stream for each attempt.
			if (download || !download_path) return true;

			download_cleanup_started = false;
			download_finished = false;
			download_owned = true;

			try {
				if (atomic) {
					// Keep the temporary file beside the destination so rename stays
					// on the same filesystem and can atomically replace an existing file.
					download_temp_path = Path.join( Path.dirname(download_path), '.pixl-request-' + Tools.generateShortID() + '.tmp' );
					download = fs.createWriteStream(download_temp_path, { flags: 'wx' });
					download.once('open', function() { download_temp_owned = true; });
				}
				else download = fs.createWriteStream(download_path);
			}
			catch (err) {
				clearTimers();
				if (callback && !callback_fired) failRequest( err );
				return false;
			}

			return true;
		};

		// reject bad characters in headers, which can crash node's writeHead() call
		for (var key in options.headers) {
			if (!checkIsHttpToken(key)) {
				callback_fired = true;
				return callback( new Error("Invalid characters in header name: " + key) );
			}
			if (checkInvalidHeaderChar(options.headers[key])) {
				callback_fired = true;
				return callback( new Error("Invalid characters in header value: " + key + ": " + options.headers[key]) );
			}
		}
		
		// handle timeouts
		var receivedPacket = false;
		var handleTimeout = function(msg, ms) {
			if (receivedPacket && idleTimeout) {
				// data received since last timeout, reset timer
				receivedPacket = false;
				timer = setTimeout( function() { handleTimeout(msg, ms); }, idleTimeout );
				return;
			}
			if (!aborted) {
				clearTimers();
				aborted = true;
				req.destroy();
				if (callback && !callback_fired) {
					// check for retry
					if (retries) {
						restoreOptions(
							follow,
							(typeof(retries) == 'number') ? (retries - 1) : retries,
							Math.min( retryDelay * 2, retryDelayMax )
						);
						
						perf.count('retries', 1);
						options.perf = self.finishPerf(perf, old_perf);
						
						// recurse into self for retry
						retryRequest( url, retryDelay );
						return;
					}
					
					failRequest( new Error(msg + " (" + ms + " ms)") );
				}
			}
		}; // timeout
		
		var handleSocketError = function(e) {
			// handle socket-related error
			if (callback && !aborted) {
				aborted = true;
				var msg = e.toString();
				if (msg.match(/ENOTFOUND/)) msg = "DNS: Failed to lookup IP from hostname: " + options.hostname;
				else if (msg.match(/ECONNREFUSED/)) msg = "Connection Refused: Failed to connect to host: " + options.hostname;
				else if (e.errno && ErrNo.code[e.errno]) {
					msg = ucfirst(ErrNo.code[e.errno].description) + " (" + e.message + ")";
				}
				clearTimers();
				if (!callback_fired) {
					// check for retry
					if (retries) {
						restoreOptions(
							follow,
							(typeof(retries) == 'number') ? (retries - 1) : retries,
							Math.min( retryDelay * 2, retryDelayMax )
						);
						
						perf.count('retries', 1);
						options.perf = self.finishPerf(perf, old_perf);
						
						// recurse into self for retry
						retryRequest( url, retryDelay );
						return;
					}
					
					failRequest( new Error(msg) );
				}
			}
		}; // handleSocketError
			
		// monitor outgoing multipart uploads for idle socket timeout
		var startUploadMonitor = function() {
			if (!is_form || !idleTimeout || !post_data) return;
			var sentPacket = false;
			
			var markPacket = function() {
				// reset dead man's switch for upload idle timeout
				sentPacket = true;
			};
			
			var handleUploadTimeout = function() {
				if (sentPacket && idleTimeout) {
					// data sent since last timeout, reset timer
					sentPacket = false;
					upload_timer = setTimeout( handleUploadTimeout, idleTimeout );
					return;
				}
				handleTimeout('Idle Timeout', idleTimeout);
			};
			
			clearUploadMonitor = function() {
				if (upload_timer) { clearTimeout(upload_timer); upload_timer = null; }
				sentPacket = false;
				post_data.removeListener('data', markPacket);
				post_data.removeListener('error', handleSocketError);
			};
			
			post_data.on('data', markPacket);
			post_data.on('error', handleSocketError);
			upload_timer = setTimeout( handleUploadTimeout, idleTimeout );
		}; // startUploadMonitor
		
		var handleIPError = function(err) {
			// An ip-related error (whitelist or blacklist)
			if (!callback || aborted) return; // request is already done
			aborted = true;
			req.destroy();
			clearTimers();
			if (!callback_fired) {
				failRequest( err );
			}
		}; // handleIPError
		
		// construct request object
		var proto_class = (parts.protocol == 'https:') ? https : http;
		req = proto_class.request( options, function(res) {
			// got response headers
			res.on('error', handleSocketError);
			if (req.destroyed) return;
			
			perf.end('wait', perf.perf.total.start);
			
			// clear initial timeout (first byte received)
			clearTimers();
			if (idleTimeout) timer = setTimeout( function() { handleTimeout('Idle Timeout', idleTimeout); }, idleTimeout );
			
			// check for auto-redirect
			if (follow && res.statusCode.toString().match(self.followMatch) && res.headers['location']) {
				restoreOptions(
					(typeof(follow) == 'number') ? (follow - 1) : follow,
					retries,
					retryDelay
				);
				
				perf.count('redirects', 1);
				options.perf = self.finishPerf(perf, old_perf);
				
				// allow original request to finish
				res.on('data', function () {} );
				res.on('end', function() {} );
				
				// recurse into self for redirect
				clearTimers();
				retryRequest( res.headers['location'], 0 );
				return;
			}
			
			// check for retry
			if (retries && res.statusCode.toString().match(self.retryMatch)) {
				// if the server supplied a valid Retry-After header, use it for this retry
				var retryAfter = res.headers['retry-after'];
				if (retryAfter) {
					retryAfter = retryAfter.toString().trim();
					var retryAfterDelay = retryAfter.match(/^\d+$/) ?
						(parseInt(retryAfter, 10) * 1000) : (Date.parse(retryAfter) - Date.now());
					if (!isNaN(retryAfterDelay)) retryDelay = Math.max( 0, retryAfterDelay );
				}
				
				restoreOptions(
					follow,
					(typeof(retries) == 'number') ? (retries - 1) : retries,
					Math.min( retryDelay * 2, retryDelayMax )
				);
				
				perf.count('retries', 1);
				options.perf = self.finishPerf(perf, old_perf);
				
				// allow original request to finish
				res.on('data', function () {} );
				res.on('end', function() {} );
				
				// recurse into self for retry
				clearTimers();
				retryRequest( url, retryDelay );
				return;
			}
			
			// user might want non-success response codes to be considered errors
			var err = null;
			if (self.autoError && !res.statusCode.toString().match(self.successMatch)) {
				err = new Error( "HTTP " + res.statusCode + " " + res.statusMessage + ": " + url );
				err.code = res.statusCode;
				err.headers = res.headers;
				err.url = url;
			}
			
			// abort controller
			if (signal) {
				var aborter = function() {
					if (aborted || callback_fired) return;
					aborted = true;
					req.abort();
					failRequest( new Error("Request Aborted"), res );
				};
				signal.addEventListener('abort', aborter, { once: true });
				if (signal.aborted) aborter();
			}
			
			if (download_target) {
				// stream content to a pipe
				res.on('data', function (chunk) {
					// reset dead man's switch for idle timeout
					receivedPacket = true;
					if (progress) progress(chunk, res);
				} );
				
				download_finish_handler = function() {
					download_finished = true;
					clearTimers();
					perf.end('receive', perf.perf.total.start);
					if (callback && !callback_fired) {
						callback_fired = true;
						if (download_temp_path) {
							// Wait for the file descriptor to close before renaming, and
							// report completion only after the destination is replaced.
							var stream = download;
							var finish = function(final_err) {
								cleanupDownloadTemp( function(cleanup_err) {
									callback( final_err || cleanup_err, res, stream, self.finishPerf(perf, old_perf) );
								} );
							};
							stream.once('error', function(close_err) { err = err || close_err; });
							stream.once('close', function() {
								// HTTP errors selected by autoError must preserve the old file.
								if (err) return finish(err);
								fs.rename( download_temp_path, download_path, function(rename_err) {
									if (!rename_err) download_temp_owned = false;
									finish(rename_err);
								} );
							} );
							return;
						}
						callback( err, res, download, self.finishPerf(perf, old_perf) );
					}
				};

				download_error_handler = function(err) {
					// Local stream errors are not retried, but we still clean up the pipe.
					if (callback_fired) return;
					aborted = true;
					clearTimers();
					if (req && !req.destroyed) req.destroy();
					failRequest( err, res );
				};
				
				if (pre_download) {
					if (!download && !createDownloadStream()) return;
					download.on('finish', download_finish_handler);
					download.on('error', download_error_handler);

					// special callback to handle raw stream externally
					if (pre_download( null, res, download ) === false) {
						// special pre-abort case, switch to buffer mode and close our path stream
						cleanupDownload();
						download = null;
						download_target = null;
					}
				}
				else if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bbr\b/i) && hasBrotli) {
					// brotli stream
					if (!download && !createDownloadStream()) return;
					download.on('finish', download_finish_handler);
					download.on('error', download_error_handler);

					download_source = res;
					download_decompressor = zlib.createBrotliDecompress();
					download_decompressor.on('error', download_error_handler);
					res.pipe( download_decompressor ).pipe( download );
				}
				else if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bgzip\b/i)) {
					// gunzip stream
					if (!download && !createDownloadStream()) return;
					download.on('finish', download_finish_handler);
					download.on('error', download_error_handler);

					download_source = res;
					download_decompressor = zlib.createGunzip();
					download_decompressor.on('error', download_error_handler);
					res.pipe( download_decompressor ).pipe( download );
				}
				else if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bdeflate\b/i)) {
					// inflate stream
					if (!download && !createDownloadStream()) return;
					download.on('finish', download_finish_handler);
					download.on('error', download_error_handler);

					download_source = res;
					download_decompressor = zlib.createInflate();
					download_decompressor.on('error', download_error_handler);
					res.pipe( download_decompressor ).pipe( download );
				}
				else {
					// response is not encoded
					if (!download && !createDownloadStream()) return;
					download.on('finish', download_finish_handler);
					download.on('error', download_error_handler);

					download_source = res;
					res.pipe( download );
				}
			} // stream mode
			
			if (!download) {
				var chunks = [];
				var total_bytes = 0;
				
				res.on('data', function (chunk) {
					// got chunk of data
					chunks.push( chunk );
					total_bytes += chunk.length;
					receivedPacket = true;
					if (progress) progress(chunk, res);
				} );
				
				res.on('end', function() {
					// end of response
					clearTimers();
					perf.end('receive', perf.perf.total.start);
					if (socket) {
						perf.count('bytes_sent', (socket.bytesWritten || 0) - (socket._pixl_orig_bytes_written || 0));
						perf.count('bytes_received', (socket.bytesRead || 0) - (socket._pixl_orig_bytes_read || 0));
						socket._pixl_orig_bytes_written = socket.bytesWritten || 0;
						socket._pixl_orig_bytes_read = socket.bytesRead || 0;
					}
					
					// prepare data
					if (total_bytes) {
						var buf = Buffer.concat(chunks, total_bytes);
						
						// check for encoding
						if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bbr\b/i) && hasBrotli && callback) {
							// brotli decompress
							zlib.brotliDecompress( buf, function(zerr, data) {
								perf.end('decompress', perf.perf.total.start);
								if (!callback_fired) {
									callback_fired = true;
									callback( err || zerr, res, data, self.finishPerf(perf, old_perf) );
								}
							} );
						}
						else if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bgzip\b/i) && callback) {
							// gunzip data first
							zlib.gunzip( buf, function(zerr, data) {
								perf.end('decompress', perf.perf.total.start);
								if (!callback_fired) {
									callback_fired = true;
									callback( err || zerr, res, data, self.finishPerf(perf, old_perf) );
								}
							} );
						}
						else if (self.autoDecompress && res.headers['content-encoding'] && res.headers['content-encoding'].match(/\bdeflate\b/i) && callback) {
							// inflate data first
							zlib.inflate( buf, function(zerr, data) {
								perf.end('decompress', perf.perf.total.start);
								if (!callback_fired) {
									callback_fired = true;
									callback( err || zerr, res, data, self.finishPerf(perf, old_perf) );
								}
							} );
						}
						else {
							// response content is not encoded (or autoDecompress is false)
							if (callback && !callback_fired) {
								callback_fired = true;
								callback( err, res, buf, self.finishPerf(perf, old_perf) );
							}
						}
					}
					else {
						// response content is empty
						if (callback && !callback_fired) {
							callback_fired = true;
							callback( err, res, Buffer.alloc(0), self.finishPerf(perf, old_perf) );
						}
					}
				} ); // end
			} // buffer mode
			
		} ); // request
		
		req.on('socket', function(sock) {
			// hook some socket events once we have a reference to it
			socket = sock;
			
			// socket may already be connected if reusing keep-alive
			if (!socket.connecting) clearConnectTimer();
			
			if (!socket._pixl_request_hooked) {
				socket._pixl_request_hooked = true;
				
				// Disable the Nagle algorithm.
				socket.setNoDelay( true );
				
				socket.once('lookup', function(err, address, family, hostname) {
					// track DNS lookup time
					perf.end('dns', perf.perf.total.start);
					
					// whitelist/blacklist checks here
					if (self.whitelist && !self.whitelist.check(address)) {
						return handleIPError( new Error("IP is not whitelisted: " + address) );
					}
					if (self.blacklist && self.blacklist.check(address)) {
						return handleIPError( new Error("IP is blacklisted: " + address) );
					}
					
					// possibly cache IP for future lookups
					if (self.dnsTTL) {
						dns_cache[ options.hostname ] = {
							ip: address,
							expires: ((new Date()).getTime() / 1000) + self.dnsTTL
						};
					}
				} );
				
				socket.once('connect', function() {
					// track socket connect time
					clearConnectTimer();
					perf.end('connect', perf.perf.total.start);
				} );
				
				// JH 2024-07-03 we should not need an error listener on the socket
				// socket.on( 'error', handleSocketError );
			} // not hooked
		} ); // socket
		
		req.on('finish', function() {
			// track data send time (only really works for POST/PUT)
			clearUploadMonitor();
			perf.end('send', perf.perf.total.start);
		} );
		
		// assume this is a socket error too
		req.on('error', handleSocketError );
		
		if (timeout) {
			// set initial socket timeout which aborts the request
			// this is cleared at first byte, then we rely on the socket idle timeout
			timer = setTimeout( function() { handleTimeout('Request Timeout', timeout); }, timeout );
		}
		if (connectTimeout && (!socket || socket.connecting)) {
			// set connect timeout (includes DNS + socket connect)
			connect_timer = setTimeout( function() { handleTimeout('Connect Timeout', connectTimeout); }, connectTimeout );
		}
		
		if (post_data !== null) {
			// write post data to socket
			if (is_form) {
				startUploadMonitor();
				post_data.pipe( req );
			}
			else {
				// Note: Sending data with req.end() prevents chunked transfer encoding
				req.end( post_data );
				// req.write( post_data );
				// req.end();
			}
		}
		else req.end();
	}
	
	finishPerf(perf, old_perf) {
		// finalize perf, adjust metrics and total
		// order: dns, connect, send, wait, receive, decompress
		var p = perf.perf;
		
		if (p.decompress && p.receive) p.decompress.elapsed -= p.receive.elapsed;
		if (p.receive && p.wait) p.receive.elapsed -= p.wait.elapsed;
		if (p.wait && p.send) p.wait.elapsed -= p.send.elapsed;
		if (p.send && p.connect) p.send.elapsed -= p.connect.elapsed;
		if (p.connect && p.dns) p.connect.elapsed -= p.dns.elapsed;
		
		for (var key in p) {
			if (p[key].elapsed) p[key].elapsed = Math.max(0, p[key].elapsed);
		}
		
		if (old_perf) {
			// import perf from previous retry/redirect
			if (old_perf.perf && old_perf.perf[perf.totalKey]) {
				for (var key in old_perf.perf) {
					if (key == perf.totalKey) {
						perf.perf[key].start = old_perf.perf[key].start;
					}
					else {
						if (!perf.perf[key]) perf.perf[key] = {};
						if (!perf.perf[key].end) perf.perf[key].end = 1;
						if (!perf.perf[key].elapsed) perf.perf[key].elapsed = 0;
						var elapsed = old_perf.perf[key].elapsed;
						perf.perf[key].elapsed += (elapsed / (old_perf.scale / perf.scale)) || 0;
					}
				}
			}
			
			if (old_perf.counters) {
				for (var key in old_perf.counters) {
					perf.count( key, old_perf.counters[key] );
				}
			}
		} // old_perf
		
		perf.count('requests', 1);
		perf.end();
		
		return perf;
	}
	
});

function ucfirst(text) {
	// capitalize first character only, lower-case rest
	return text.substring(0, 1).toUpperCase() + text.substring(1, text.length).toLowerCase();
};
