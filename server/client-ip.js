import { isIP } from "node:net";

// The address every per-IP rate limit is keyed on.
//
// Behind the reverse proxy the socket peer is the proxy itself, so the client
// address has to come from a header. Only the last X-Forwarded-For entry is
// usable: the proxy appends the peer it actually saw there, while everything
// before it, and X-Real-IP as a whole, arrives as the client sent it. Reading
// either of those let a client pick a fresh "address" per request and walk
// past every limit, the admin login's included.
export function clientIp(headers, socketAddress, trustProxy) {
  if (trustProxy) {
    const hop = (headers.get("x-forwarded-for") || "").split(",").pop().trim();
    if (isIP(hop)) return hop;
  }
  return socketAddress || "unknown";
}

// One client address as the sign-up limits see it. `network` is what the
// hourly sign-up limit counts: an IPv4 address, or the /64 of an IPv6
// address, since a phone's IPv6 privacy addresses change within it. `prefix`
// is the wider block the sign-up log groups networks by: /24 or /48. An IPv4
// address written as IPv6 (`::ffff:192.0.2.1`) counts as IPv4.
export function ipNetworks(ip) {
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  const address = mapped ? mapped[1] : ip;
  if (isIP(address) === 4)
    return {
      address,
      network: address,
      prefix: `${address.split(".").slice(0, 3).join(".")}.0/24`,
    };
  if (isIP(address) === 6) {
    const groups = ipv6Groups(address);
    return {
      address: groups.join(":"),
      network: `${groups.slice(0, 4).join(":")}::/64`,
      prefix: `${groups.slice(0, 3).join(":")}::/48`,
    };
  }
  return { address, network: address, prefix: address };
}

// The eight groups of an IPv6 address, without leading zeros.
function ipv6Groups(address) {
  let text = address.toLowerCase().split("%")[0];
  const v4 = /(\d+)\.(\d+)\.(\d+)\.(\d+)$/.exec(text);
  if (v4) {
    const [a, b, c, d] = v4.slice(1).map(Number);
    text = `${text.slice(0, v4.index)}${((a << 8) | b).toString(16)}:${((c << 8) | d).toString(16)}`;
  }
  const [head, tail] = text.split("::");
  const left = head ? head.split(":") : [];
  const right = tail ? tail.split(":") : [];
  const gap = tail === undefined ? 0 : 8 - left.length - right.length;
  return [...left, ...Array(gap).fill("0"), ...right].map((group) =>
    parseInt(group, 16).toString(16),
  );
}
