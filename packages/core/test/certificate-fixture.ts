// Failed sends as Bun and Node report them, and a local HTTPS server whose
// certificate no program trusts.
import { onTestFinished } from 'bun:test'

/** The finished text for a certificate from an unknown authority. */
export const untrustedText = (program: 'OpenCode' | 'Pi', code: string) =>
  `This computer's network checks HTTPS with a certificate that ${program} doesn't trust. Set NODE_EXTRA_CA_CERTS to your company's root certificate file and restart ${program}. (${code})`

// The address stands for what a real error may carry and nobody may be shown.
const address = 'https://private.invalid/v1'

export const certificateErrors = [
  {
    runtime: 'Bun',
    code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
    error: () =>
      Object.assign(new TypeError('unable to verify the first certificate'), {
        code: 'UNABLE_TO_VERIFY_LEAF_SIGNATURE',
        path: address,
      }),
  },
  {
    runtime: 'Node',
    code: 'SELF_SIGNED_CERT_IN_CHAIN',
    error: () =>
      new TypeError('fetch failed', {
        cause: Object.assign(
          new Error(`self-signed certificate in chain at ${address}`),
          { code: 'SELF_SIGNED_CERT_IN_CHAIN' },
        ),
      }),
  },
]

/** A dropped connection, which has nothing to do with certificates. */
export const connectionReset = () =>
  Object.assign(new Error('The socket connection was closed unexpectedly.'), {
    code: 'ECONNRESET',
  })

// Made for these tests only. The key protects nothing, and the certificate is
// valid for `localhost` until 2126.
const key = `-----BEGIN PRIVATE KEY-----
MIGHAgEAMBMGByqGSM49AgEGCCqGSM49AwEHBG0wawIBAQQgXDDgSeweW+BioiPs
bc/+5SSqzUSjS+FLaU+Df+WXwjKhRANCAAT627+yvxcJPEFTghHDnb8ygeBIRwp9
TXEgLjFU7UsIG+fdd8mDr4KMPjIji+ptqTASPhFTyUBsnJSzmsGufPjL
-----END PRIVATE KEY-----
`
const cert = `-----BEGIN CERTIFICATE-----
MIIBOTCB36ADAgECAgkA7hJvkNP8aj0wCgYIKoZIzj0EAwIwFDESMBAGA1UEAwwJ
bG9jYWxob3N0MCAXDTI2MTIyNDIwMzUwM1oYDzIxMjYxMTMwMjAzNTAzWjAUMRIw
EAYDVQQDDAlsb2NhbGhvc3QwWTATBgcqhkjOPQIBBggqhkjOPQMBBwNCAAT627+y
vxcJPEFTghHDnb8ygeBIRwp9TXEgLjFU7UsIG+fdd8mDr4KMPjIji+ptqTASPhFT
yUBsnJSzmsGufPjLoxgwFjAUBgNVHREEDTALgglsb2NhbGhvc3QwCgYIKoZIzj0E
AwIDSQAwRgIhAKJLRG9YxEB+hHDGW9N+ZTGv9Y37CF1IN+KKRF6W+V2JAiEAo0L5
HaYFI41eCoS4ymnCI0wAGURNWv80vopu1ad0m0g=
-----END CERTIFICATE-----
`

/** Starts the server; `origin` is where it answers and `seen` what reached it. */
export function selfSignedServer() {
  let seen = 0
  const server = Bun.serve({
    port: 0,
    hostname: '127.0.0.1',
    tls: { key, cert },
    fetch() {
      seen++
      return new Response('unexpected')
    },
  })
  onTestFinished(() => server.stop(true))
  return { origin: `https://localhost:${server.port}`, seen: () => seen }
}
