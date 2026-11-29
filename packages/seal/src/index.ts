// @allod/seal: Allod's client-side encryption, the same in the browser and in Node. Keys from
// recovery words and a passphrase, age files (whole, streamed, or in parts), encrypted names.
// Node-only helpers (places on disk, encrypting on arrival) are in "@allod/seal/node".
// The design: spec/encryption.md.

export { SealError } from "./errors.ts";
export {
  CHUNK,
  type CipherRange,
  cipherRangeOf,
  decryptBytes,
  decryptRange,
  decryptStream,
  encryptBytes,
  encryptStream,
  fileKeyOf,
  HEAD_GUESS,
  payloadKeyOf,
  payloadSizeOf,
  plainSizeOf,
  type ReadPlain,
  type ReadRange,
  readHead,
  type SealedHead,
  SealedReader,
  SealingFile,
  TAG,
} from "./files.ts";
export {
  hashKeyOf,
  identityOfSeed,
  isRecipient,
  type KeyPair,
  keyedHash,
  keyPairFromWords,
  lockIdentity,
  looksLikeLockedIdentity,
  passphraseStrength,
  recipientOf,
  SCRYPT_WORK_FACTOR,
  type Strength,
  seedOfIdentity,
  toHex,
  unlockIdentity,
} from "./keys.ts";
export {
  type EntryKey,
  formatNameLine,
  isId,
  KEYS_DIR,
  NAMES_FILE,
  type NameDetails,
  type NameLine,
  newEntryKey,
  newId,
  openEntryKey,
  openName,
  parseNames,
  RECIPIENTS_FILE,
  RULE_FILE,
  sealName,
} from "./names.ts";
export {
  parseRange,
  SEALED_STREAM_PREFIX,
  SealedStream,
  type SealedStreamOptions,
  sealedStreamUrl,
} from "./sealed-stream.ts";
export {
  checkWords,
  newRecoveryWords,
  splitWords,
  WORD_COUNT,
  WORDS,
  wordsToEntropy,
} from "./words.ts";
