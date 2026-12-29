const { BROWSER_USER_AGENT } = require('./constants');
const { validateUrl } = require('./validate-url');

const PROXY_HEADERS = {
  'User-Agent': BROWSER_USER_AGENT,
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
};

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 5;

function isPdfPath(urlString) {
  const pathname = new URL(urlString).pathname.toLowerCase();
  return pathname.endsWith('.pdf');
}

function isPdfContentType(contentType) {
  return (contentType || '').includes('application/pdf');
}

async function fetchWithValidatedRedirects(fetchFn, url, options = {}) {
  let current = url;

  for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
    await validateUrl(current);
    const response = await fetchFn(current, { ...options, redirect: 'manual' });
    if (!REDIRECT_STATUSES.has(response.status)) {
      return { response, url: current };
    }

    const location = response.headers.get('location');
    if (!location) {
      return { response, url: current };
    }
    current = new URL(location, current).href;
  }

  const err = new Error('Too many redirects');
  err.status = 502;
  throw err;
}

async function assertPublicRedirectChain(fetchFn, url, options = {}) {
  await fetchWithValidatedRedirects(fetchFn, url, options);
}

async function fetchPdfAsBase64(fetchFn, url) {
  const { response, url: finalUrl } = await fetchWithValidatedRedirects(fetchFn, url, {
    method: 'GET',
    headers: PROXY_HEADERS,
  });
  if (!response.ok) {
    const err = new Error(`Failed to fetch: ${response.statusText}`);
    err.status = response.status;
    throw err;
  }
  const arrayBuffer = await response.arrayBuffer();
  return {
    isPdf: true,
    pdfBase64: Buffer.from(arrayBuffer).toString('base64'),
    url: finalUrl,
  };
}

async function headIsPdf(fetchFn, url) {
  try {
    const { response } = await fetchWithValidatedRedirects(fetchFn, url, {
      method: 'HEAD',
      headers: PROXY_HEADERS,
    });
    if (!response.ok) return false;
    return isPdfContentType(response.headers.get('content-type'));
  } catch {
    return false;
  }
}

module.exports = {
  PROXY_HEADERS,
  isPdfPath,
  isPdfContentType,
  fetchPdfAsBase64,
  headIsPdf,
  fetchWithValidatedRedirects,
  assertPublicRedirectChain,
};
