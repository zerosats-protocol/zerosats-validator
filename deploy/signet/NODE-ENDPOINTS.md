# Public node endpoint

Set `ZSAT_PUBLIC_API_URL` in `/etc/zsat/node.env` to publish a node API endpoint, for example
`https://node.example.org:8443`. The environment variable takes precedence over `nodes.public_api_url` in the config;
the service validates the value at startup and refuses to start if it is malformed. An empty value leaves the node
out of the discovery list.

The API listener may stay on a private HTTP port behind a TLS reverse proxy. Configure a public DNS name and a
Let's Encrypt certificate, or use a Let's Encrypt IP address certificate when publishing an IP address. Browsers
must be able to validate the HTTPS certificate; self-signed certificates are not supported. Public `apiUrl` values
cannot contain paths, query strings, fragments, or user information.

A proxy must pass the client address to the node (for nginx: `proxy_set_header X-Real-IP $remote_addr;`) and the
node must be told to read it (`ZSAT_CLIENT_ADDRESS_HEADER=x-real-ip`). Otherwise every request reaches the node from
the proxy's address and the relay's per-client limits apply to all users together.

The node includes its configured URL in each signed DIGEST. `/nodes` lists only currently valid stakes that published
a nonempty URL in their latest DIGEST. Wallets treat every URL as untrusted and compare state roots from three
randomly selected endpoints before using node status.
