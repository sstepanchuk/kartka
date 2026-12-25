// One Durable Object per artifact (ARCHITECTURE 3.1, 5.2, 5.4). Name = artifact id.
// Contract: ArtifactRPC in ../../contracts/artifact-rpc.ts; its modules in docs/CODEMAP.md 5.
//
// The thin class: each RPC goes to its group's function of the same name with the card's state (card.ts), and the
// group parses its input at the point its order rules set. Groups: access.ts (getMeta, resolveAccess), lifecycle.ts,
// share-links.ts, members.ts, data.ts, files.ts, follow.ts, sockets/protocol.ts.

import type { DocPath, Query, WriteOp } from "@kartka/proto/data";
import type { ArtifactId, FileId, LinkId } from "@kartka/proto/ids";
import type { LinkLevel } from "@kartka/proto/share";
import { DurableObject } from "cloudflare:workers";
import type {
  AgentViewOptions,
  ArtifactRPC,
  Caller,
  CommitInput,
  CreateInput,
  DataJsonOptions,
  FilesPage,
  FollowClaims,
  FollowCut,
  MemberCaller,
  ReadCursor,
} from "../../contracts/artifact-rpc.ts";
import type { ExtendInput } from "../../domain/sharing.ts";
import type { LinkClaims, OwnerClaims, RootClaims } from "../../tokens/mac.ts";
import { getMeta, resolveAccess } from "./access.ts";
import { Card } from "./card.ts";
import { agentView, dataCollections, dataGet, dataJson, dataQuery, dataWrite } from "./data.ts";
import { canUpload, forgetFile, getFile, listFiles, recordFile } from "./files.ts";
import { followCut, vouch } from "./follow.ts";
import { alarm, commitVersion, create, restore, trash } from "./lifecycle.ts";
import { addMember, getMemberByEmail, removeMember } from "./members.ts";
import { createLink, extendLink, listLinks, revokeLink } from "./share-links.ts";
import { closed, message, upgrade } from "./sockets/protocol.ts";

export class ArtifactDO extends DurableObject<Env> implements ArtifactRPC {
  /** The test seam of time: every instance in the isolate reads it. Production keeps the default. */
  static clock: () => number = () => Date.now();

  private readonly card: Card;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.card = new Card(
      ctx,
      () => this.env,
      () => ArtifactDO.clock(),
    );
    // Keepalive answered by the runtime without waking the object.
    ctx.setWebSocketAutoResponse(new WebSocketRequestResponsePair("ping", "pong"));
    void ctx.blockConcurrencyWhile(async () => this.card.wake());
  }

  /** Test seams: the Space chain and the fan-outs still running, which tests await through runInDurableObject. */
  private get spaceChain(): Promise<void> {
    return this.card.space.chain;
  }

  private set spaceChain(chain: Promise<void>) {
    this.card.space.chain = chain;
  }

  private get fanning(): Set<Promise<void>> {
    return this.card.follows.fanning;
  }

  /** Only the WebSocket upgrade. */
  override fetch(request: Request) {
    return upgrade(this.card, request);
  }

  override webSocketMessage(ws: WebSocket, raw: string | ArrayBuffer) {
    return message(this.card, ws, raw);
  }

  override async webSocketClose(ws: WebSocket) {
    closed(this.card, ws);
  }

  override async webSocketError(ws: WebSocket) {
    closed(this.card, ws);
  }

  override alarm() {
    return alarm(this.card);
  }

  create(input: CreateInput) {
    return create(this.card, input);
  }

  commitVersion(caller: Caller, input: CommitInput) {
    return commitVersion(this.card, caller, input);
  }

  getMeta(caller: Caller) {
    return getMeta(this.card, caller);
  }

  resolveAccess(caller: Caller) {
    return resolveAccess(this.card, caller);
  }

  trash(caller: MemberCaller) {
    return trash(this.card, caller);
  }

  restore(caller: MemberCaller) {
    return restore(this.card, caller);
  }

  createLink(caller: MemberCaller, input: { person: string; level: LinkLevel; expiresAt: number | null }) {
    return createLink(this.card, caller, input);
  }

  listLinks(caller: MemberCaller) {
    return listLinks(this.card, caller);
  }

  revokeLink(caller: MemberCaller, linkId: LinkId) {
    return revokeLink(this.card, caller, linkId);
  }

  extendLink(caller: MemberCaller, linkId: LinkId, input: ExtendInput) {
    return extendLink(this.card, caller, linkId, input);
  }

  getMemberByEmail(email: string) {
    return getMemberByEmail(this.card, email);
  }

  addMember(caller: MemberCaller, email: string) {
    return addMember(this.card, caller, email);
  }

  removeMember(caller: MemberCaller, email: string) {
    return removeMember(this.card, caller, email);
  }

  dataGet(caller: Caller, path: DocPath) {
    return dataGet(this.card, caller, path);
  }

  dataQuery(caller: Caller, query: Query, opts?: { since?: number; cursor?: ReadCursor; maxBytes?: number }) {
    return dataQuery(this.card, caller, query, opts);
  }

  dataCollections(caller: Caller) {
    return dataCollections(this.card, caller);
  }

  dataWrite(caller: Caller, ops: WriteOp[], opts?: { writeId?: string }) {
    return dataWrite(this.card, caller, ops, opts);
  }

  dataJson(caller: LinkClaims | OwnerClaims | FollowClaims, opts?: DataJsonOptions) {
    return dataJson(this.card, caller, opts);
  }

  agentView(caller: LinkClaims | OwnerClaims | MemberCaller | FollowClaims, opts?: AgentViewOptions) {
    return agentView(this.card, caller, opts);
  }

  recordFile(caller: Caller, file: { id: FileId; name: string; type: string; size: number }) {
    return recordFile(this.card, caller, file);
  }

  canUpload(caller: Caller, size: number) {
    return canUpload(this.card, caller, size);
  }

  forgetFile(caller: Caller, fileId: FileId) {
    return forgetFile(this.card, caller, fileId);
  }

  listFiles(caller: Caller, page?: FilesPage) {
    return listFiles(this.card, caller, page);
  }

  getFile(caller: Caller, fileId: FileId) {
    return getFile(this.card, caller, fileId);
  }

  vouch(root: RootClaims, to: ArtifactId, opts?: { count?: true }) {
    return vouch(this.card, root, to, opts);
  }

  followCut(cut: FollowCut) {
    return followCut(this.card, cut);
  }
}
