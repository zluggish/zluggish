import { z } from 'zod';

export const tlsStatus = z.object({
  mode: z.enum(['managed', 'legacy', 'custom']),
  canRotate: z.boolean(),
  certificate: z
    .object({
      fingerprint256: z.string(),
      thumbprint: z.string(),
      notBefore: z.string(),
      notAfter: z.string(),
      hosts: z.array(z.string()),
      key: z.string(),
    })
    .nullable(),
  serverAddress: z.string(),
  zwiftHostNames: z.array(z.string()),
});

export type TlsStatus = z.infer<typeof tlsStatus>;
