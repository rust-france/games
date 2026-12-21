'use strict';

// curl emits a fixed trailer, separate from the API body or redirect URL.
// Keep the HTTP code at the end for the API and at the start for the ZIP.
const metrics = 'RF1 %{time_namelookup} %{time_connect} %{time_appconnect} %{time_starttransfer} %{size_download}';
const apiFormat = '\n' + metrics + ' %{http_code}';
const zipFormat = '%{http_code}\\n%{redirect_url}\\n' + metrics;
const api = 'api.github.com';
const hosts = new Set(['github.com','release-assets.githubusercontent.com','objects.githubusercontent.com','github-releases.githubusercontent.com']);
const zipHost = domain => hosts.has(domain);
const descriptions = new Map([
    ['complete','HTTP response received'], ['redirect','redirect received'], ['http','HTTP request failed'],
    ['dns','DNS lookup failed'], ['connect','connection failed'], ['tls','TLS negotiation failed'],
    ['certificate','TLS certificate verification failed'], ['empty','empty response'],
    ['timeout','timeout (stage unknown)'], ['connect-or-tls-timeout','timeout after DNS (TCP or TLS)'],
    ['tls-timeout','timeout after TCP (TLS not confirmed)'],
    ['response-timeout','timeout waiting for a response after TLS'], ['transfer-timeout','timeout during response'],
    ['partial','incomplete download'], ['receive','receive error'], ['write','local write failed'],
    ['size','size limit exceeded'], ['interrupted','request interrupted'], ['unknown','request failed (stage unknown)']
]);

function stage(code, status, times) {
    if (code === null) return 'interrupted';
    if (code === 28) {
        if (status || times?.[3] || times?.[4]) return 'transfer-timeout';
        if (times?.[2]) return 'response-timeout';
        if (times?.[1]) return 'tls-timeout';
        if (times?.[0]) return 'connect-or-tls-timeout';
        return 'timeout';
    }
    if (code === 0) {
        if (status === 200) return 'complete';
        if ([301,302,303,307,308].includes(status)) return 'redirect';
        return status ? 'http' : 'unknown';
    }
    return ({6:'dns',7:'connect',18:'partial',22:'http',23:'write',35:'tls',52:'empty',
        56:'receive',60:'certificate',63:'size'})[code] || 'unknown';
}

// Parse only the final, bounded metrics line. No stdout, stderr, URL, address,
// headers, environment or free-form exception text may reach the history.
function observe(history, request, run) {
    const start = performance.now();
    let output, code = 0;
    try {
        output = run();
        return output;
    } catch (e) {
        output = e.stdout;
        code = Number.isInteger(e.status) && e.status > 0 && e.status <= 255 ? e.status : null;
        throw e;
    } finally {
        if (history) {
            const elapsed_ms = Math.round(performance.now()-start);
            const text = typeof output === 'string' || Buffer.isBuffer(output) ? String(output) : '';
            const isApi = request.source === 'api';
            const last = text.slice(text.lastIndexOf('\n')+1);
            const trailer = isApi ? last.slice(0,-4) : last;
            const times = /^RF1(?: \d{1,9}(?:\.\d{1,6})?){5}$/.test(trailer) ?
                trailer.split(' ').slice(1).map(Number) : null;
            const http = isApi ? (times || code === 0 ? last.slice(-3) : '') : text.split('\n',1)[0].trim();
            const status = /^[1-5]\d\d$/.test(http) ? Number(http) : null;
            history.record({phase:'oxide-request',source:request.source,domain:request.domain,hop:request.hop,
                attempt:request.attempt,status,curl:code,stage:stage(code,status,times),elapsed_ms});
        }
    }
}

function projectRequest(raw, row, number) {
    const {source, domain, stage, status, hop, curl, attempt, elapsed_ms} = raw;
    if (!['api','zip'].includes(source)) return null;
    if (!number(attempt,3,1) || number(hop,3) === null || !descriptions.has(stage) ||
        (source === 'api' ? domain !== api || hop !== 0 : !zipHost(domain) || (hop === 0 && domain !== 'github.com')))
        return null;
    return {...row,source,domain,attempt,hop:number(hop,3),status:number(status,599,100),
        curl:number(curl,255),stage,elapsed_ms:number(elapsed_ms,0x7fffffff)};
}

function describeRequest(r) {
    if (!r.domain) return 'Oxide ' + r.source.toUpperCase() + '  |  HTTP ' + r.status;
    const step = r.source === 'api' ? 'release API' : r.hop ? 'ZIP redirect ' + r.hop : 'ZIP request';
    const parts = ['Oxide ' + r.attempt + '/3', step, r.domain];
    if (r.status) parts.push('HTTP ' + r.status);
    if (r.stage !== 'complete') parts.push(descriptions.get(r.stage));
    if (r.curl) parts.push('curl ' + r.curl);
    if (r.elapsed_ms !== null) parts.push((r.elapsed_ms / 1000).toFixed(3) + ' s');
    return parts.join('  |  ');
}

module.exports = {apiFormat, zipFormat, api, zipHost, observe, projectRequest, describeRequest};
