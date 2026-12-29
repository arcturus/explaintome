const dns = require('dns').promises;
const { URL } = require('url');

const BLOCKED_HOSTNAMES = new Set(['localhost', 'metadata.google.internal']);

function isPrivateIpv4(ip) {
  const parts = ip.split('.').map(Number);
  if (parts.length !== 4 || parts.some((n) => Number.isNaN(n) || n < 0 || n > 255)) return true;
  const [a, b] = parts;
  if (a === 127) return true;
  if (a === 10) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true;
  if (a === 0) return true;
  return false;
}

function parseIpv4Octets(ip) {
  if (!/^\d+\.\d+\.\d+\.\d+$/.test(ip)) return null;
  const parts = ip.split('.').map(Number);
  if (parts.some((n) => n > 255)) return null;
  return parts;
}

function ipv4FromHextets(hi, lo) {
  return `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
}

function parseIpv6Hextets(ip) {
  let raw = String(ip || '').toLowerCase();
  const zone = raw.indexOf('%');
  if (zone !== -1) raw = raw.slice(0, zone);
  if (!raw) return null;

  let ipv4Tail = null;
  if (raw.includes('.')) {
    const idx = raw.lastIndexOf(':');
    if (idx === -1) return null;
    ipv4Tail = parseIpv4Octets(raw.slice(idx + 1));
    if (!ipv4Tail) return null;
    raw = raw.slice(0, idx);
  }

  const halves = raw.split('::');
  if (halves.length > 2) return null;

  const head = halves[0] ? halves[0].split(':') : [];
  const tail = halves.length === 2 && halves[1] ? halves[1].split(':') : [];
  if ([...head, ...tail].some((part) => part === '' || !/^[0-9a-f]{1,4}$/.test(part))) {
    return null;
  }

  const tailLen = tail.length + (ipv4Tail ? 2 : 0);
  const missing = 8 - (head.length + tailLen);
  if (halves.length === 1) {
    if (missing !== 0) return null;
  } else if (missing < 0) {
    return null;
  }

  const filled = [
    ...head,
    ...Array(halves.length === 2 ? missing : 0).fill('0'),
    ...tail,
  ];
  const hextets = filled.map((part) => parseInt(part, 16));
  if (ipv4Tail) {
    hextets.push((ipv4Tail[0] << 8) | ipv4Tail[1], (ipv4Tail[2] << 8) | ipv4Tail[3]);
  }
  if (hextets.length !== 8 || hextets.some((n) => Number.isNaN(n) || n < 0 || n > 0xffff)) {
    return null;
  }
  return hextets;
}

function isPrivateIpv6(ip) {
  const h = parseIpv6Hextets(ip);
  if (!h) return true;

  // Unspecified (::) and loopback (::1)
  if (h.slice(0, 7).every((x) => x === 0) && (h[7] === 0 || h[7] === 1)) return true;
  // Link-local fe80::/10
  if ((h[0] & 0xffc0) === 0xfe80) return true;
  // Unique local fc00::/7
  if ((h[0] & 0xfe00) === 0xfc00) return true;
  // Multicast ff00::/8
  if ((h[0] & 0xff00) === 0xff00) return true;

  const prefix96Zero = h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0;
  // IPv4-mapped ::ffff:0:0/96 (dotted or hex form, including DNS results)
  if (prefix96Zero && h[5] === 0xffff) {
    return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  }
  // IPv4-translated ::ffff:0:0:0/96
  if (h[0] === 0 && h[1] === 0 && h[2] === 0 && h[3] === 0 && h[4] === 0xffff && h[5] === 0) {
    return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  }
  // Deprecated IPv4-compatible ::/96
  if (h.slice(0, 6).every((x) => x === 0)) {
    return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  }
  // NAT64 well-known prefix 64:ff9b::/96
  if (h[0] === 0x64 && h[1] === 0xff9b && h[2] === 0 && h[3] === 0 && h[4] === 0 && h[5] === 0) {
    return isPrivateIpv4(ipv4FromHextets(h[6], h[7]));
  }
  // 6to4 2002::/16 embeds the IPv4 address in the next 32 bits
  if (h[0] === 0x2002) {
    return isPrivateIpv4(ipv4FromHextets(h[1], h[2]));
  }

  return false;
}

function assertPublicAddress(address) {
  const ip = address.address;
  if (address.family === 4 && isPrivateIpv4(ip)) {
    throw new Error('URL resolves to a private network address');
  }
  if (address.family === 6 && isPrivateIpv6(ip)) {
    throw new Error('URL resolves to a private network address');
  }
}

async function validateUrl(urlString) {
  let parsed;
  try {
    parsed = new URL(urlString);
  } catch {
    throw new Error('Invalid URL');
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error('Only http and https URLs are allowed');
  }

  const hostname = parsed.hostname.replace(/^\[|\]$/g, '');
  if (BLOCKED_HOSTNAMES.has(hostname.toLowerCase())) {
    throw new Error('URL hostname is not allowed');
  }

  if (parsed.username || parsed.password) {
    throw new Error('URLs with credentials are not allowed');
  }

  const port = parsed.port ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  if (port < 1 || port > 65535) {
    throw new Error('Invalid port');
  }

  if (hostname.includes(':') || hostname.includes('%')) {
    assertPublicAddress({ address: hostname, family: 6 });
    return parsed;
  }

  if (/^\d+\.\d+\.\d+\.\d+$/.test(hostname)) {
    assertPublicAddress({ address: hostname, family: 4 });
    return parsed;
  }

  const addresses = await dns.lookup(hostname, { all: true });
  for (const addr of addresses) {
    assertPublicAddress(addr);
  }

  return parsed;
}

module.exports = { validateUrl };
