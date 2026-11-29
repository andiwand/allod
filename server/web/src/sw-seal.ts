// The service worker's part for encrypted files (see sw.js, which loads this as /sw-seal.js):
// answers /sealed-stream/ requests by decrypting ranges with the device's key. The contract is
// in packages/seal/src/sealed-stream.ts. Built on its own as a classic script (vite.config.ts).
import { SealedStream } from "@allod/seal";
import { readIdentity } from "@allod/web-ui/keyring";

const sealed = new SealedStream({ identity: () => readIdentity() });

(self as unknown as { allodSeal: unknown }).allodSeal = {
  handles: (url: URL) => SealedStream.handles(url),
  respond: (request: Request) => sealed.respond(request),
  forget: () => sealed.forget(),
};
