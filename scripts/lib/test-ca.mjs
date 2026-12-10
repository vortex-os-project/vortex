// Test helper: a throw-away certificate authority built at test time with Node's crypto only (no openssl
// binary, nothing read from or written to the machine's trust store). Certificates are minimal X.509 v3
// (ECDSA P-256, SHA-256) with the extensions TLS verification needs: basic constraints, key usage,
// subject/authority key ids, and for server certificates the subject alternative names and serverAuth.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { isIP } from "node:net";

function len(n) {
  if (n < 0x80) return Buffer.from([n]);
  const b = [];
  for (let v = n; v > 0; v = Math.floor(v / 256)) b.unshift(v & 0xff);
  return Buffer.from([0x80 | b.length, ...b]);
}
const tlv = (tag, content) => Buffer.concat([Buffer.from([tag]), len(content.length), content]);
const seq = (...items) => tlv(0x30, Buffer.concat(items));
const set = (...items) => tlv(0x31, Buffer.concat(items));
const ctx = (n, content) => tlv(0xa0 + n, content); // explicit, constructed
function int(buf) {
  let b = Buffer.from(buf);
  while (b.length > 1 && b[0] === 0 && !(b[1] & 0x80)) b = b.subarray(1);
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b]);
  return tlv(0x02, b);
}
function oid(s) {
  const p = s.split(".").map(Number);
  const out = [40 * p[0] + p[1]];
  for (const v of p.slice(2)) {
    const enc = [];
    let x = v;
    do { enc.unshift(x & 0x7f); x = Math.floor(x / 128); } while (x > 0);
    for (let i = 0; i < enc.length - 1; i++) enc[i] |= 0x80;
    out.push(...enc);
  }
  return tlv(0x06, Buffer.from(out));
}
const utf8 = (s) => tlv(0x0c, Buffer.from(s, "utf8"));
const octets = (b) => tlv(0x04, b);
const bits = (b, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), b]));
function utc(d) {
  const p = (n) => String(n).padStart(2, "0");
  return tlv(0x17, Buffer.from(`${p(d.getUTCFullYear() % 100)}${p(d.getUTCMonth() + 1)}${p(d.getUTCDate())}${p(d.getUTCHours())}${p(d.getUTCMinutes())}${p(d.getUTCSeconds())}Z`, "ascii"));
}
const name = (cn) => seq(set(seq(oid("2.5.4.3"), utf8(cn))));
const ext = (id, critical, value) => seq(oid(id), ...(critical ? [tlv(0x01, Buffer.from([0xff]))] : []), octets(value));
const ECDSA_SHA256 = seq(oid("1.2.840.10045.4.3.2"));

function keyId(spkiDer) {
  // RFC 5280 method 1 in spirit (a hash of the public key); any stable value works for chain building
  return createHash("sha1").update(spkiDer).digest();
}

function build({ subject, issuer, spki, issuerKey, issuerSpki, ca, sans }) {
  const now = Date.now();
  const exts = [
    ext("2.5.29.19", true, ca ? seq(tlv(0x01, Buffer.from([0xff]))) : seq()),
    // CA: keyCertSign + cRLSign; server: digitalSignature
    ext("2.5.29.15", true, ca ? bits(Buffer.from([0x06]), 1) : bits(Buffer.from([0x80]), 7)),
    ext("2.5.29.14", false, octets(keyId(spki))),
    ext("2.5.29.35", false, seq(tlv(0x80, keyId(issuerSpki)))),
  ];
  if (!ca) {
    const names = (sans || []).map((s) => (isIP(s) === 4 ? tlv(0x87, Buffer.from(s.split(".").map(Number))) : tlv(0x82, Buffer.from(s, "ascii"))));
    exts.push(ext("2.5.29.17", false, seq(...names)));
    exts.push(ext("2.5.29.37", false, seq(oid("1.3.6.1.5.5.7.3.1"))));
  }
  const tbs = seq(
    ctx(0, int(Buffer.from([2]))),
    int(randomBytes(12)),
    ECDSA_SHA256,
    name(issuer),
    seq(utc(new Date(now - 24 * 3600_000)), utc(new Date(now + 30 * 24 * 3600_000))),
    name(subject),
    spki,
    ctx(3, seq(...exts)),
  );
  const sig = sign("sha256", tbs, issuerKey);
  const der = seq(tbs, ECDSA_SHA256, bits(sig));
  return `-----BEGIN CERTIFICATE-----\n${der.toString("base64").match(/.{1,64}/g).join("\n")}\n-----END CERTIFICATE-----\n`;
}

// A new CA: { cert (PEM), issue({ cn, sans }) -> { cert, key } (PEM) }.
export function createTestCa(cn = "vortex test CA") {
  const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
  const spki = publicKey.export({ type: "spki", format: "der" });
  const cert = build({ subject: cn, issuer: cn, spki, issuerKey: privateKey, issuerSpki: spki, ca: true });
  return {
    cert,
    issue({ cn: leafCn = "localhost", sans = ["localhost", "127.0.0.1"] } = {}) {
      const k = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
      const leafSpki = k.publicKey.export({ type: "spki", format: "der" });
      return {
        cert: build({ subject: leafCn, issuer: cn, spki: leafSpki, issuerKey: privateKey, issuerSpki: spki, ca: false, sans }),
        key: k.privateKey.export({ type: "pkcs8", format: "pem" }),
      };
    },
  };
}
