// Lambda Function URL (payload v2) handler. All logic is injected through `deps` so tests run offline.
import { createNotifyHandler } from "@io-kit/notify/server";
import { createContentSource } from "./content.js";
import { isMediaPublished } from "./media-visible.js";
import { createMediaBrowser } from "./media-browser.js";
import { createCommentSource, purgeThread, refusePendingGraduation, toCommentPrincipal } from "./comments.js";
import { createNotifier, queryFollowers, scanSubscribedPrincipals, TEMPLATE_REGISTRY } from "./notify.js";
import { BASE_PATH, ROUTES, matchRoute } from "./routes.js";
import { currentFeatureGate, previewOf } from "./features.js";
import { createUploads } from "./uploads.js";
import { createWebUpload } from "./web-upload.js";
import { createGuard } from "./guard.js";
import { uploadPhotosFor } from "./comment-photos.js";
import { checkLocation } from "./upload-guard.js";
import { HttpError, errorResponse, json, logSafeError } from "./http.js";
import { countPendingAccessRequests } from "./me.js";
import { createLinks } from "./links.js";
import { createOnThisDay } from "./onthisday/service.js";
import { createLifeState } from "./life-state.js";
import { createSubscriptions } from "./subscriptions.js";
import { createContribReader } from "./contrib-read.js";
import { bearerOf, unauthenticated } from "./sync/auth.js";
import { syncContext } from "./sync/guard.js";
import { editingOn } from "./records/edit-bundle.js";
import { circleIds, loadProposal, visibleProposal } from "./records/proposal-store.js";
import { getSyncHead, isPersonWithdrawn } from "./sync/store.js";
import { createAccessRequests } from "./access-requests.js";
import { createGraduation } from "./graduate.js";
import { createPostGraduation } from "./post-graduate.js";
import { createModeration } from "./moderation.js";
import { createChatService, serviceUnauthenticated } from "./chat.js";
import { createCompositeMemberReader } from "./allowlist-store.js";

export function createHandler(deps) {
  const { ddb, cmds, table, authenticate, ulid, now = () => Date.now(), log = console } = deps;
  const uid = () => ulid(now());
  const pushEnabled = Boolean(deps.webpush && deps.vapid);
  // HFY-TSK-238: the feature gate (src/features.js). index.js passes the deployed one; without it every feature is off and nobody is uat.
  const features = deps.features ?? currentFeatureGate();
  const routes = deps.routes ?? ROUTES; // tests mount extra (gated) routes through routes.js defineRoutes
  // HFY-TSK-164: the chat service routes' sources (src/chat.js). Built once, because the directory caches its answer for 5 minutes. The composite allowlist
  // reader (DynamoDB items over io's S3 file) decides who is a member; index.js passes the one it shares, a test passes readEntries and gets its own.
  const chat = deps.chat ?? createChatService({
    ddb, cmds, table, now, log, readEntries: deps.readEntries, resolveLabel: deps.resolveLabel,
    // the directory reads strictly: a failed table read is a 503, never the file's answer, so a revoked grant is not listed (the hub keeps its snapshot)
    memberReader: deps.directoryMemberReader ?? (deps.readEntries && ddb ? createCompositeMemberReader({ readEntries: deps.readEntries, ddb, cmds, table, now, log, strict: true }) : deps.memberReader),
    subscriptions: deps.subscriptions, preferences: deps.preferences, webpush: deps.webpush, vapid: deps.vapid,
  });
  // HFY-TSK-194: the parsed on-this-day index and its in-flight load, shared by every request of this container (a service is built per request).
  const onThisDayCache = {};
  // HFY-TSK-426: the container-wide life-state evidence (activity per person, 10 minutes), shared by every request like the on-this-day index.
  const lifeStateCache = {};
  // Persist first (BRD2 D2-15): with an inbox store wired (hfy-inbox-delivery-api) the producers run even without push.
  const notifyActive = pushEnabled || Boolean(deps.inbox);
  const inboxStore = deps.inbox; // the kit NotificationStore (index.js wires DynamoNotificationStore)
  const mediaBucket = deps.mediaBucket ?? "harrisonfamily-frontend";
  // R-18 on posts, comments and the MCP tools (privacy-guard-existing-paths). guardDob is the HFY_GUARD_DOB switch (index.js):
  // off until io answers Q2-17 line 5, so only contact kinds are refused; refusals log counts per code only.
  const guard = createGuard({ dob: deps.guardDob === true, log });
  // The location-metadata check on a post's new attachments, with the API's own S3 client. No client => no new attachments.
  const checkUpload = deps.s3 ? (key) => checkLocation(mediaBucket, key, { s3: deps.s3 }) : undefined;
  /** Post-commit side effects (push fan-out, thread cleanup): the write already succeeded, so failures are logged, never returned. */
  const afterCommit = async (label, fn) => {
    try {
      await fn();
    } catch (e) {
      log.error?.(`${label} failed (write already committed)`, logSafeError(e));
    }
  };

  // `via` is the origin stamped on contribution events: "ui" for HTTP, "mcp" for a tool call (invoke).
  function build(actor, event, preview, via = "ui") {
    const notifier = createNotifier({
      subscriptions: deps.subscriptions, preferences: deps.preferences, webpush: deps.webpush, vapid: deps.vapid, log,
      listPrincipals: scanSubscribedPrincipals(ddb, cmds, table),
      // A recipient's inbox write follows featureOn for the RECIPIENT, never the actor's preview header.
      inbox: deps.inbox, featureOn: (name, principal) => features.featureOn(name, principal),
      // Sources for the PLN-002 producers (admins, member principals, record followers); absent => that producer notifies nobody.
      getAdmins: deps.getAdmins, listMembers: deps.listMembers, followersOf: queryFollowers(ddb, cmds, table),
    });
    const base = { ddb, cmds, table, actor, now, ulid, uid, via };
    const commenterIds = async (threadId) => {
      const ids = new Set();
      let key;
      for (let i = 0; i < 20; i += 1) {
        const r = await ddb.send(new cmds.QueryCommand({
          TableName: table, KeyConditionExpression: "PK = :pk AND begins_with(SK, :sk)",
          ExpressionAttributeValues: { ":pk": `THREAD#${threadId}`, ":sk": "C#" }, ...(key ? { ExclusiveStartKey: key } : {}),
        }));
        for (const it of r.Items ?? []) if (it.comment?.author?.id) ids.add(it.comment.author.id);
        key = r.LastEvaluatedKey;
        if (!key) break;
      }
      return [...ids];
    };
    // `store` is the record-store context of the editing routes: reads (records/index.js) and, with the extra members, applyBatch() (sync/apply.js).
    const store = { ddb, cmds, table, now, uid, log, hooks: deps.syncHooks, idPolicy: deps.idPolicy, txnOpts: deps.txnOpts, guardDob: deps.guardDob === true, via, completeAccessRequest: deps.completeAccessRequest,
      // The gramps_ids behind sign-ins (members and admins): POST /api/admin/deletes never deletes one of those people. Absent when the lists are not wired.
      // These are io's S3 lists only; a sign-in that exists as a DynamoDB ALLOW# item alone is checked per Person target by the delete route itself (listAllowBySub).
      // An empty member list (its source was unavailable) answers an empty set, which the delete route treats as "unknown" and refuses (fail closed).
      accountIds: deps.listMembers ? async () => {
        const members = await deps.listMembers();
        return members.size ? new Set([...members, ...(deps.getAdmins ? await deps.getAdmins() : [])]) : new Set();
      } : undefined };
    // A post whose thread holds a photo with a graduation under way is not deleted (409 graduation_pending): the thread purge would take the comment the retry needs.
    // hfy-moderation-ask-api: an author's edit that answers a request_changes or an ask tells the asking admin (moderation_resolved) after the commit; it never fails the edit.
    const onModerationResolved = (n) => afterCommit("moderation resolved notification", () => notifier.onModeration({ kind: "resolved", ...n }));
    const content = createContentSource({ ...base, onModerationResolved, audit: deps.audit, mediaPublicBase: deps.mediaPublicBase, guard, checkUpload, beforeDelete: (post) => refusePendingGraduation(base, `post:${post.id}`) });
    const comments = createCommentSource({
      ...base, onModerationResolved, viewer: toCommentPrincipal(actor), audit: deps.commentAudit, maxLength: deps.maxCommentLength ?? 1000, guard,
      photos: uploadPhotosFor({ ddb, cmds, table, bucket: mediaBucket, base: deps.mediaPublicBase, now, s3: deps.s3 }), // HEAD + checkLocation + UPLOAD# binding for comment photos
      getPost: (id) => content.get(id),
      // A proposal:<ulid> thread: dark with HFY_EDITING, and visible only inside the proposal's visibility set (the proposer, admins, owners of the targeted pages).
      proposalVisible: async (id) => editingOn() && (await visibleProposal(store, actor, id)) !== null,
      mediaVisible: (grampsId) => isMediaPublished({ ddb, cmds, table }, grampsId), // a media:<id> thread is as visible as its Media in the person gallery (HFY-TSK-387-0I)
      isWithdrawn: (grampsId) => isPersonWithdrawn({ ddb, cmds, table }, grampsId), // a withdrawn person's thread is 404 to all but an admin (HFY-TSK-178)
      // Without push or an inbox store there is nobody to notify: skip the post read and the commenters Query entirely.
      onCreated: (c, { parent }) => notifyActive && afterCommit("comment notification", async () => {
        if (c.threadId.startsWith("proposal:")) {
          // The proposer stands where a post's author does; a mention or a reply reaches only the proposal's visibility set (PS-09).
          const proposal = await loadProposal(store, c.threadId.slice(9));
          if (!proposal) return;
          await notifier.onComment(c, { parent }, { postAuthorId: proposal.proposer.id, earlierCommenters: await commenterIds(c.threadId), visibleTo: await circleIds(proposal, deps.getAdmins) });
          return;
        }
        const postAuthorId = c.threadId.startsWith("post:") ? (await content.get(c.threadId.slice(5))).author.id : undefined;
        const earlierCommenters = await commenterIds(c.threadId);
        await notifier.onComment(c, { parent }, { postAuthorId, earlierCommenters });
      }),
    });
    const afterPublished = (post) => afterCommit("publish notification", () => notifier.onPublished(post));
    // A deleted post takes its discussion with it (each removed comment is audited); best effort after the post delete. A comment whose photo
    // graduation is pending stays (purgeThread): the graduation route removes it once it is no longer pending.
    const afterPostDeleted = (id) => afterCommit("post thread purge", () => purgeThread(base, `post:${id}`, actor.id));
    const notifyHandler = () =>
      createNotifyHandler({
        vapidPublicKey: deps.vapidPublicKey ?? "", subscriptions: deps.subscriptions, preferences: deps.preferences, getPrincipal: () => actor.id,
        ...(inboxStore ? { inbox: inboxStore, registry: TEMPLATE_REGISTRY } : {}),
      })(event);
    const uploads = deps.presignPut ? createUploads({ presignPut: deps.presignPut, uid, ddb, cmds, table, now, bucket: mediaBucket, publicBase: deps.mediaPublicBase }) : { presign: async () => { throw new HttpError(503, "unavailable", "uploads are not configured"); } };
    const accessRequestCount = () => countPendingAccessRequests({ ddb, cmds, table });
    // HFY-TSK-141: the access-request admin domain. It also supplies the approval's completeAccessRequest hook (a person.create proposal that came from
    // a request links it in the approval's own transaction) unless a test or index.js wired its own.
    const accessRequests = deps.accessRequests ?? createAccessRequests({
      ddb, cmds, table, now, uid, log, txnOpts: deps.txnOpts, mailer: deps.mailer, requesterMailer: deps.requesterMailer, notify: notifier.notify, getAdmins: deps.getAdmins, isOwner: deps.isOwner,
      personFacts: deps.personFacts, readEntries: deps.readEntries, guardDob: deps.guardDob === true,
    });
    if (deps.completeAccessRequest === undefined) {
      store.completeAccessRequest = accessRequests.completeAccessRequest;
      store.afterCompleteAccessRequest = accessRequests.afterComplete;
    }
    /** For route handlers: is `name` on for this caller (their own preview header counts only if they are uat)? */
    const featureOn = (name) => features.featureOn(name, actor, { preview });
    // hfy-graduate-api: comments.graduate. deps.applyBatch, deps.mintHandle and deps.graduateAfterPhase are the test seams (fake applyBatch, fixed handle, fault injection).
    const graduation = createGraduation({
      ddb, cmds, table, store, s3: deps.s3, bucket: mediaBucket, notifier, guard, now, uid, log, via,
      ...(deps.applyBatch ? { apply: deps.applyBatch } : {}), ...(deps.mintHandle ? { mint: deps.mintHandle } : {}), ...(deps.graduateAfterPhase ? { afterPhase: deps.graduateAfterPhase } : {}),
    });
    // HFY-TSK-387-0G: post photos graduate to Gramps Media on publish, behind the postGraduateV1 flag (featureOn for the post's author, default off). Best effort after the post's own commit.
    const postGraduation = createPostGraduation({
      ddb, cmds, table, store, s3: deps.s3, bucket: mediaBucket, mediaPublicBase: deps.mediaPublicBase, enabled: (post) => features.featureOn("postGraduateV1", post?.author?.id), now, log,
      ...(deps.applyBatch ? { apply: deps.applyBatch } : {}), ...(deps.mintHandle ? { mint: deps.mintHandle } : {}), ...(deps.graduateAfterPhase ? { afterPhase: deps.graduateAfterPhase } : {}),
    });
    // HFY-TSK-388-0A: member portrait and new-media uploads (web-upload.js), behind the mediaAddV1 and portraitV1 gates.
    const webUpload = createWebUpload({
      ddb, cmds, table, store, s3: deps.s3, bucket: mediaBucket, now, log,
      ...(deps.applyBatch ? { apply: deps.applyBatch } : {}), ...(deps.mintHandle ? { mint: deps.mintHandle } : {}), ...(deps.graduateAfterPhase ? { afterPhase: deps.graduateAfterPhase } : {}),
    });
    const graduatePostPhotos = (post) => afterCommit("post photo graduation", () => postGraduation.graduate(post));
    // hfy-moderation-api-core: the moderation routes over this request's sources; the notice to the author runs after the commit and never fails it.
    const moderation = createModeration({
      ddb, cmds, table, actor, content, comments, notifier, afterCommit,
      // HFY-TSK-216: the record targets (note, mediaref, media) write a MOD# overlay and a marker op through applyBatch, behind moderationRecordsV1.
      store, featureOn, guard, listMembers: deps.listMembers, getOwners: deps.getOwners, now, uid, log,
      ...(deps.applyBatch ? { apply: deps.applyBatch } : {}),
    });
    const links = createLinks({ ...base, store, readIndex: deps.readMediaIndex, publicBase: deps.mediaPublicBase, log });
    // HFY-TSK-387-0E: the Media Browser reads (GET /api/media, /api/media/:id). Thumbnails come from the published media index (deps.readMediaIndex); absent => 503, never an open list.
    const media = createMediaBrowser({ ctx: store, actor, content, readIndex: deps.readMediaIndex, publicBase: deps.mediaPublicBase, log });
    // HFY-TSK-426 (lifeStateV1, display only): the activity evidence and the admin's confirmed-living mark; on this day reads them to leave out a birthday line for someone whose status is unknown.
    const lifeState = createLifeState({ ddb, cmds, table, actor, now, uid, accountIds: store.accountIds, personExists: deps.personExists, personIndex: deps.readPersonIndex, cache: lifeStateCache, log });
    const onThisDay = createOnThisDay({ ddb, cmds, table, actor, now, uid, source: deps.onThisDaySource, daysOn: () => featureOn("onThisDayDays"), lifeOn: () => featureOn("lifeStateV1"), lifeSnapshot: () => lifeState.snapshot(), cache: onThisDayCache, log });
    const subscriptions = createSubscriptions({ ...base, personExists: deps.personExists ?? (async () => { throw new Error("person lookup not configured"); }) });
    const contrib = createContribReader({ ddb, cmds, table, actor, now, log, accountIds: store.accountIds });
    const isOwner = typeof deps.isOwner === "function" ? deps.isOwner : async () => false;
    return { chat, store, isOwner, content, media, comments, moderation, graduation, postGraduation, webUpload, graduatePostPhotos, links, onThisDay, lifeState, subscriptions, contrib, notifier, notifyHandler, uploads, afterPublished, afterPostDeleted, accessRequestCount, accessRequests, featureOn, log };
  }

  /**
   * Run a route's own handler for a non-HTTP caller (the MCP tools): same registry, same gate, validation, Q-4 and audit. Returns {status, body}.
   * A tool call carries no preview header, so a dark route is open to it only for a uat actor.
   */
  async function invoke(actor, routeName, { params = {}, query = {}, body = {} } = {}) {
    const route = routes.find((r) => r.name === routeName);
    if (!route) throw new HttpError(404, "not_found", "no such route");
    await features.check(route.gate, actor);
    return route.handler({ ...build(actor, {}, undefined, "mcp"), actor, params, query, body, event: {} });
  }

  async function handler(event) {
    const ctx = { requestId: event.requestContext?.requestId };
    try {
      const method = (event.requestContext?.http?.method ?? event.httpMethod ?? "GET").toUpperCase();
      let path = (event.rawPath ?? event.path ?? "/").replace(/\/+$/, "") || "/";
      if (path === BASE_PATH || !path.startsWith(`${BASE_PATH}/`)) throw new HttpError(404, "not_found", "no such route");
      path = path.slice(BASE_PATH.length);

      const preview = previewOf(event);
      const { route, params, candidates } = matchRoute(method, path, routes, event.queryStringParameters ?? {});
      if (!route) {
        if (candidates.length === 0) throw new HttpError(404, "not_found", "no such route");
        // Another method on a known path is 405, unless every route on that path is dark for this caller: then the path does not exist (404).
        let visible = candidates.some((r) => !r.gate || r.gate.type === "exempt");
        if (!visible) {
          const caller = await authenticate(event);
          for (const r of candidates) if (!visible) visible = await features.allows(r.gate, caller, { preview });
        }
        throw visible ? new HttpError(405, "method_not_allowed", "method not allowed") : new HttpError(404, "not_found", "no such route");
      }

      ctx.route = route.name;
      // HFY-TSK-172: a `sync-bearer` route (/api/sync/*) takes the desktop client's bearer token and never the session cookie. Its switch
      // (SYNC_API_ENABLED) runs before the token is looked at, so a disabled API answers 404 not_enabled to everyone.
      // HFY-TSK-279: a route marked `cookieOwner` (the conflict decision) also takes the gramps-owner's session when no bearer is sent; no session either is the same 401.
      const cookieActor = route.auth === "sync-bearer" && route.cookieOwner === true && !bearerOf(event) ? await authenticate(event) : null;
      const bearer = route.auth === "sync-bearer" && !cookieActor;
      let actor;
      let sync;
      const syncStore = () => ({ ddb, cmds, table, now, uid, uuid: deps.uuid, log, s3: deps.s3, presignPut: deps.presignPut, presignGet: deps.presignGet, syncBucket: deps.syncBucket, mediaBucket, hooks: deps.syncHooks, idPolicy: deps.idPolicy, txnOpts: deps.txnOpts });
      if (cookieActor) {
        await features.check(route.gate, cookieActor, { preview });
        const owner = typeof deps.isOwner === "function" ? await deps.isOwner(cookieActor.id).catch(() => false) : false;
        actor = { ...cookieActor, web: { owner: owner === true } };
        const head = await getSyncHead({ ddb, cmds, table });
        sync = { head, writesEnabled: head?.writes_enabled !== false, checkTree() {}, store: syncStore() };
      } else if (bearer) {
        await features.check(route.gate, undefined, { preview });
        if (typeof deps.authenticateSync !== "function") throw unauthenticated(); // not wired: closed
        actor = await deps.authenticateSync(event); // throws the 401
        sync = await syncContext({ ctx: { ddb, cmds, table }, event, actor, route, now });
        // The push routes (HFY-TSK-173) also take the blob wiring (s3, presignPut, the media bucket) and applyBatch's hooks, id policy and test seams.
        sync.store = syncStore();
      } else if (route.auth === "service") {
        // HFY-TSK-164: /api/chat/* takes the chat Worker's ES256 service JWT and never the session cookie. Not wired => closed (401).
        if (typeof deps.authenticateService !== "function") throw serviceUnauthenticated();
        actor = await deps.authenticateService(event); // throws the 401
        await features.check(route.gate, actor, { preview });
      } else {
        actor = await authenticate(event);
        // HFY-TSK-238: the gate runs before the 401, so a dark route is a 404 to a signed-out caller too and never reveals that it exists.
        await features.check(route.gate, actor, { preview, params, ctx: { ddb, cmds, table, now } });
        if (!actor) throw new HttpError(401, "unauthenticated", "sign in required");
      }

      let body = {};
      const hasBody = method === "POST" || method === "PUT" || method === "PATCH";
      if (hasBody) {
        const ct = (event.headers?.["content-type"] ?? "").toLowerCase();
        if (!ct.startsWith("application/json")) throw new HttpError(415, "unsupported_media_type", "content-type must be application/json");
        const raw = event.body ? (event.isBase64Encoded ? Buffer.from(event.body, "base64").toString("utf8") : event.body) : "{}";
        try {
          body = JSON.parse(raw || "{}");
        } catch {
          throw new HttpError(400, "validation", "invalid JSON body");
        }
        if (body === null || typeof body !== "object" || Array.isArray(body)) throw new HttpError(400, "validation", "body must be a JSON object");
      }

      const r = await route.handler({ ...build(actor, event, preview), actor, params, query: event.queryStringParameters ?? {}, body, event, ...(sync ? { sync } : {}) });
      if (r.statusCode !== undefined) return { ...r, headers: { "cache-control": "no-store", ...r.headers } }; // notify handler result
      return json(r.status, r.body, r.headers);
    } catch (e) {
      return errorResponse(e, log, ctx);
    }
  }
  handler.invoke = invoke;
  return handler;
}
