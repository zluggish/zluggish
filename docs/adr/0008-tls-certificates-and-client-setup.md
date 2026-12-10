# 0008. TLS certificates and client setup

The old certificate shared by earlier servers has a public private key. Each server therefore makes its own end-entity certificate for the Zwift host names, which cannot sign other certificates. A client that trusts it trusts nothing else.

- The subject names the server, so setup scripts can find what they installed before, also after rotation.
- The web setup page repeats the server's file names and Zwift host names, so they must stay equal.

## Notes

### `server/src/http/client-setup.ts`

- `legacyCertificateBody`: The first line identifies the old shared certificate in Zwift's PEM bundle.
- `serverUnit`: The OU that names this server in the subject, which setup uses to find what it installed before.
- `setupFileName`: File names start with the first 8 thumbprint digits, so files from different certificates differ.
- `windowsSetupScript`: A batch file that runs the PowerShell below it as administrator. Windows needs CRLF line ends.
- `macosSetupScript`: A POSIX shell script for Zwift on macOS. It trusts the certificate in the System keychain, for TLS only.

### `server/src/repositories/certificate.repository.ts`

- `CertificateRequest › serverId`: Names this server in the subject, so a client setup script can find the certificates it installed before.
- `time`: UTCTime through 2049, GeneralizedTime after, as RFC 5280 requires.
- `subjectPublicKey`: The key bits of a DER SubjectPublicKeyInfo, which the key identifier hashes (RFC 5280, 4.2.1.2).
- `subjectPublicKey`, at `return spki.subarray(key.start + 1, key.end);`: The first content byte of the BIT STRING counts its unused bits.
- `CertificateRepository › create`: A new ECDSA P-256 key and a self-signed certificate for the Zwift host names. The certificate is an end-entity certificate: its key usage cannot sign other certificates, and its extended key usage is TLS server authentication only. A client that trusts it trusts nothing else.
- `CertificateRepository › create › notBefore`: A few minutes of slack for clients whose clock runs behind the server's.
- `CertificateRepository › create › signature`: ecdsa-with-SHA256 takes no parameters (RFC 5758, 3.2).
- `CertificateRepository › create › tbs`, at `extension('2.5.29.15', bits(Buffer.from([0x80]), 7), true),`: digitalSignature only: never keyCertSign.
- `CertificateRepository › createApkSigner`: A new ECDSA P-256 key and a self-signed certificate that signs the server's rebuilt Android apps. Android checks only that every later version is signed by the same certificate, never its dates or issuer.
- `CertificateRepository › write`: Replace the stored key and certificate in one atomic write, readable by the server's user only.

### `server/src/services/tls.service.ts`

- `TlsMode`:

  ```text
  How the API listener serves TLS.

  - `managed`: the server generated its own key, kept in storage.
  - `legacy`: a configured or stored copy of the old shared Zwift certificate. Its private key is public.
  - `custom`: the files named by `tls.certFile` and `tls.keyFile`.
  ```

- `legacyCertificateThumbprint`: Identifies the old shared Zwift certificate, whose private key is public.
- `make › serverId`: The subject's server ID of the current managed certificate, so rotation keeps it.
- `make`, at `start: Effect.fn('TlsService.start')(function* () {`: Generate the managed certificate on first start, including after a storage migration.
- `make`, at `if (operation !== lastOperation) {`: A retried request, or a second click while the key is generated, rotates once.

### `web/src/app/Install.svelte`

- `path`:

  ```text
  `/install` sets up this browser's own system; `/install/windows`, `/install/macos` and `/install/linux` set
     up that system, and `/install/manual` shows the certificate and hosts line for any system. Any other path is the
     Apps page's to show.
  ```

- `changed`: The rider typed over the address the server advertises, so offer it back.
- `command`: The file name the server gives the shell script, so the page can show the exact command to run.
- at `address = status.serverAddress;`: The advertised IP as the server is configured, even 127.0.0.1: the web app's own address may differ.

### `web/src/app/InstallPhone.svelte`

- `file`: The name the server gives the certificate download, so the adb commands match the file.
