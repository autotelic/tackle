export * from "@autotelic/protocol"
export { startMailboxService, type MailboxService } from "./service.ts"
export { openEnvelope, sealEnvelope, type EncryptedEnvelope } from "./envelope.ts"
export {
  admitMail,
  decodeMail,
  decodeTopic,
  emptyMail,
  listByTopic,
  mailCid,
  mailLexicon,
  topicLexicon,
  MAIL_NSID,
  TOPIC_NSID,
  type MailRecord,
  type Topic,
} from "./mail.ts"
export { didKeyFromEd25519, ed25519FromDidKey, signDetached, verifyDetached } from "./did.ts"
export {
  createBoardClient,
  diskPeerDirectory,
  drain,
  httpTransport,
  memoryPeerDirectory,
  messageRefOf,
  peerFromDocument,
  resolvePeer,
  sessionIdentity,
  WakeLedger,
  type Arrival,
  type BoardClient,
  type BoardPage,
  type Peer,
  type PeerDirectory,
  type PeerTransport,
  type SessionIdentity,
} from "./peer.ts"
