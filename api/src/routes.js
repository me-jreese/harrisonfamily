// Route registry. One entry per action: the handler dispatches from it and scripts/gen-caps.mjs derives caps.json from it,
// so the two cannot drift. Pure data + functions: no AWS imports here.
import { HttpError, json } from "./http.js";
import { NOTIFY_TYPES } from "./notify.js";
import { buildMe } from "./me.js";
import { describeGate, gateExempt, requireAnyFeature, requireFeature, serverSwitch } from "./features.js";
import { CHAT_AUDIENCE, CHAT_ISSUER, CHAT_MAX_LIFETIME_SECONDS, CHAT_SUBJECT } from "./chat.js";
import { SYNC_ROUTES } from "./sync/routes.js";
import { recordByGrampsId, recordGet, recordsGate } from "./records/read.js";
import { bundleGet, editingGate, meEditingExtras, schemaGet } from "./records/edit-bundle.js";
import { changesPost } from "./records/changes.js";
import { lifeDatesGet, lifeDatesPost } from "./records/life-dates.js";
import { adminDeletesPost, adminDuplicatesList } from "./records/admin-delete.js";
import { relationshipsPost, relationshipsPreview } from "./records/relationship-routes.js";
import { proposalsAmend, proposalsGet, proposalsList, proposalsWithdraw } from "./records/proposal-store.js";
import { proposalsDecide } from "./records/proposal-decision.js";
import { secondEmailGate } from "./access-requests.js";
import { SYNC_AUDIENCE, SYNC_CLIENT_ID, SYNC_ISSUER } from "./sync/auth.js";
import { ACCEPTED_GRAMPS, DEFAULT_ACCEPTED_SCHEMA, DEFAULT_MIN_CLIENT, HEADERS, LIMITS } from "./sync/guard.js";

export const API_NAME = "hfy-api";
export const API_VERSION = "0.1.0";
export const BASE_PATH = "/api";
export const SUBJECT_FORMATS = ["person:<gramps_id>", "post:<ulid>", "proposal:<ulid>"];

/** Honest ContentSource capability declaration for the posts surface (no realtime, no since()). */
export const CONTENT_CAPABILITIES = {
  list: true,
  get: true,
  createDraft: true,
  update: true,
  setVisibility: true,
  delete: true,
  drafts: true,
  audit: true,
  subscribe: false,
  since: false,
  attachments: "metadata-only",
  filters: ["subject", "type", "author", "visibility"],
};

const ok = (body, status = 200) => ({ status, body });
/** commentPhotosV1 (hfy-comments-photos-desc-api): comment photos are dark until the flag is on (or the caller is uat): 404 like a dark route. */
const commentPhotos = async (c) => {
  if (!(await c.featureOn("commentPhotosV1"))) throw new HttpError(404, "not_found", "no such route");
};

/** mediaCommentsV1 (HFY-TSK-389-0A, P4-R32): a thread whose subject starts with media: is dark (404 not_found) until the flag is on, or the caller is uat. Other subjects are untouched. */
const mediaThread = async (c, subject) => {
  if (typeof subject === "string" && subject.startsWith("media:") && !(await c.featureOn("mediaCommentsV1"))) throw new HttpError(404, "not_found", "no such thread");
};

// MCP tools are derived from this registry: a route with an `mcp` member becomes the tool `mcp.tool`, keyed in the policy table by the route name.
// `args` maps the tool arguments onto the same {params, query, body} the HTTP handler receives, so the tool runs the route's own handler (and Q-4,
// validation, audit and notifications). Tool names use underscores only (MCP-C11) and equal the parity caps action name (L-01).
export const MCP_RESOURCE = "https://harrisonfamily.us/mcp";
const str = (description) => ({ type: "string", description });
const schema = (properties, required = []) => ({ type: "object", properties, required, additionalProperties: false });
const pageArgs = { cursor: str("Opaque cursor from a previous page"), limit: { type: "integer", minimum: 1, maximum: 100 } };
const pick = (a, keys) => Object.fromEntries(keys.filter((k) => a[k] !== undefined && a[k] !== "").map((k) => [k, a[k]]));
const MCP = {
  "comments.list": { tool: "hfy_comments_list", description: "List comments on a subject (person:<gramps_id> or post:<ulid>), oldest first by default; order=desc for newest first (a cursor works only with the order that issued it), with reactions.",
    input: schema({ subject: str("person:<gramps_id> or post:<ulid>"), order: { enum: ["asc", "desc"], description: "asc (oldest first, the default) or desc (newest first)" }, ...pageArgs }, ["subject"]), args: (a) => ({ query: pick(a, ["subject", "order", "cursor", "limit"]) }) },
  "comments.create": { tool: "hfy_comments_create", description: "Create a comment (or a reply with parentId) on a subject.",
    input: schema({ subject: str("person:<gramps_id> or post:<ulid>"), body: { type: "string", maxLength: 1000 }, parentId: str("Comment id to reply to") }, ["subject", "body"]),
    args: (a) => ({ body: pick(a, ["subject", "body", "parentId"]) }) },
  "comments.delete": { tool: "hfy_comments_delete", description: "Delete any comment. Requires hfy-admin and a fresh step-up (a user-verified sign-in, amr mfa, within 5 minutes).",
    input: schema({ subject: str("person:<gramps_id> or post:<ulid>"), id: str("Comment id"), reason: str("Optional audit reason") }, ["subject", "id"]),
    args: (a) => ({ params: { id: a.id }, query: pick(a, ["subject", "reason"]) }) },
  "posts.list": { tool: "hfy_posts_list", description: "List posts, newest first (filters: subject, type, author, visibility).",
    input: schema({ subject: str("Record id"), type: { enum: ["post", "article", "document"] }, author: str("gramps_id"), visibility: { enum: ["draft", "published", "withdrawn"] }, ...pageArgs }),
    args: (a) => ({ query: pick(a, ["subject", "type", "author", "visibility", "cursor", "limit"]) }) },
  "posts.get": { tool: "hfy_posts_get", description: "Get one post by id.", input: schema({ id: str("Post id") }, ["id"]), args: (a) => ({ params: { id: a.id } }) },
  "posts.create": { tool: "hfy_posts_create", description: "Create a post as a DRAFT. Publishing is a human action in the site UI; there is no visibility argument.",
    input: schema({ type: { enum: ["post", "article", "document"] }, subject: str("Record id the post is about"), title: { type: "string", maxLength: 200 }, body: str("Post body") }, ["body"]),
    args: (a) => ({ body: { ...pick(a, ["type", "subject", "title", "body"]), visibility: "draft" } }) },
  // HFY-TSK-211 (edit-mcp-tools; editing.md 7.6): the editing reads and the one write. There is NO decide tool in v1 (DEC-E5): approving is a human action in the
  // site UI, so proposals.decide, proposals.amend and proposals.withdraw carry no `mcp` member and no policy row. `problem` hands a failing call's status and
  // error list back as the tool error text (a 422 from the privacy guard stays a 422). `preview` is the agent dry run: the route's own dry_run, so an agent gets the plan.
  // hfy_changes_submit's description states what the live server does: the shipped @io-kit/mcp 0.1.0 edge makes every caller type "human", so the policy's
  // agentMode dry_run never applies and a call without mode submits. Revisit it when the kit mints agent principals (test "the live edge today").
  "edit.get": { tool: "hfy_records_get", description: "Get the edit bundle of one record (ref = gramps_id or h:<handle>) as you may see it: {key, version, etag, obj, related, relation, viewer, policy, pending, customTypes, schemaHash}. Hidden items are left out and non-birth dates are year-only unless you are an admin or the page owner; pending lists only suggestions you may see.",
    input: schema({ cls: { enum: ["Person", "Family", "Event", "Place", "Source", "Citation", "Repository", "Media", "Note"], description: "Record class" }, ref: str("gramps_id (for example I0001) or h:<handle>") }, ["cls", "ref"]),
    args: (a) => ({ params: { cls: a.cls, ref: a.ref } }), problem: true },
  "changes.post": { tool: "hfy_changes_submit", description: "Submit edits to records: {target, base_versions, ops, note?, route?}. The fields you may edit save now and the rest becomes one suggestion for an admin to decide; there is no tool to approve. This call WRITES unless you set mode to \"dry_run\": without mode (or with mode \"execute\") it submits for real and needs an idempotency_key. With mode \"dry_run\" it writes nothing and returns the plan: {plan: {direct, review}, warnings, errors}, or planError. Preview with mode \"dry_run\" first.",
    input: schema({
      target: str("Record key such as Person:<handle>"), base_versions: { type: "object", description: "Record key to the version your edit is based on" },
      ops: { type: "array", items: { type: "object" }, description: "EditOps, each {id, op, obj, ...}: set {path, base, value}, add {path, value}, remove {path, base}, move {path}, delete {base}, create (see docs/reference/mcp-server.md for each shape)" }, note: { type: "string", maxLength: 1000 },
      route: { enum: ["auto", "review"], description: "review is for admins" }, idempotency_key: str("1 to 128 visible characters; required to submit"),
    }, ["ops"]),
    args: (a) => ({ body: pick(a, ["target", "base_versions", "ops", "note", "route", "idempotency_key"]) }), problem: true,
    preview: (a) => ({ body: { ...pick(a, ["target", "base_versions", "ops", "note", "route"]), dry_run: true } }) },
  "proposals.list": { tool: "hfy_proposals_list", description: "List suggestions: view=queue (admins), mine (default) or about-me; state, cursor, limit 1-50. Only suggestions you may see.",
    input: schema({ view: { enum: ["queue", "mine", "about-me"] }, state: str("pending, stale, approved, denied, needs_changes or withdrawn"), cursor: str("Opaque cursor from a previous page"), limit: { type: "integer", minimum: 1, maximum: 50 } }),
    args: (a) => ({ query: pick(a, ["view", "state", "cursor", "limit"]) }), problem: true },
  "proposals.get": { tool: "hfy_proposals_get", description: "Get one suggestion (state, ops, rebase status) if you proposed it, are an admin or own a page it targets; otherwise not found.",
    input: schema({ id: str("Proposal id") }, ["id"]), args: (a) => ({ params: { id: a.id } }), problem: true },
  "posts.delete": { tool: "hfy_posts_delete", description: "Delete any post and its discussion. Requires hfy-admin and a fresh step-up (a user-verified sign-in, amr mfa, within 5 minutes).",
    input: schema({ id: str("Post id") }, ["id"]), args: (a) => ({ params: { id: a.id } }) },
};
const need = (v, field) => {
  if (v === undefined || v === null || v === "") throw new HttpError(400, "validation", `${field} is required`);
  return v;
};

const CHAT_GATE = serverSwitch("CHAT_SERVICE_AUTH", ({ actor }) => actor?.service === true, { rule: "the caller is the chat service actor (a valid ES256 service JWT for aud hfy-api/chat); ChatServicePublicKeys empty refuses every token" });

/** HFY-TSK-388-0A: the flag a web upload purpose needs (the presign route and the commit read the same two). */
const WEB_UPLOAD_FLAG = Object.freeze({ portrait: "portraitV1", item: "mediaAddV1" });
/**
 * The commit's gate, decided by purpose (404 not_found while the relevant flag is off, uat principals honoured by featureOn): every known purpose in `items` needs
 * its own flag; with no known purpose (an empty or malformed body) the route is dark unless either flag is on, so a dark deploy never answers 400 to a probe.
 */
async function webCommitFlags(c, items) {
  const flags = [...new Set((Array.isArray(items) ? items : []).map((i) => WEB_UPLOAD_FLAG[i?.purpose]).filter(Boolean))];
  const ok = flags.length
    ? (await Promise.all(flags.map((f) => c.featureOn(f)))).every(Boolean)
    : (await Promise.all(Object.values(WEB_UPLOAD_FLAG).map((f) => c.featureOn(f)))).some(Boolean);
  if (!ok) throw new HttpError(404, "not_found", "no such route");
}

/**
 * HFY-TSK-238 (api-feature-gate AC3): every PLN-002 route carries `gate`: requireFeature(flag) or serverSwitch(name, check) from
 * src/features.js. The only exemption is me.get (gateExempt, BRD2 10.1). The PLN-001 routes below predate the gate and carry none;
 * test/features.test.js pins that list, so a new route without a gate fails the caps test.
 */
export const ROUTES = defineRoutes([
  {
    name: "me.get", method: "GET", path: "/me", summary: "Who you are: id, label, admin, server-computed can.*, and admin badges (no MCP tool)",
    gate: gateExempt("identity route: every surface reads it before it knows which flags are on (BRD2 10.1, io-approved)"),
    handler: async (c) => ok(await buildMe(c.actor, { accessRequestCount: c.accessRequestCount, log: c.log, extras: meEditingExtras(c.store, { log: c.log }) })),
  },
  {
    name: "links.get", method: "GET", path: "/people/:id/links", summary: "A person's profile links, their version and whether you can edit them (no MCP tool)",
    gate: requireFeature("profileLinks"),
    handler: async (c) => ok(await c.links.get(c.params.id)),
  },
  {
    name: "links.put", method: "PUT", path: "/people/:id/links", summary: "Set or clear profile links ({links: {platform: string|null}, version}): the owner sets or clears, an admin only clears (no MCP tool)",
    gate: requireFeature("profileLinks"),
    handler: async (c) => ok(await c.links.put(c.params.id, c.body)),
  },
  // On this day (HFY-TSK-194, surf-onthisday-api; surfaces.md 4.4), dark until onThisDay is on (or the caller is uat). Session routes with no MCP tool and no policy row.
  // The hide and unhide rule is the same for both: an admin, or a member whose own gramps id is among the item's people (403 otherwise).
  {
    name: "onthisday.get", method: "GET", path: "/onthisday", summary: "On this day for ?date=YYYY-MM-DD (a real day) and ?tzOffset=<minutes, Date.getTimezoneOffset(), within +-840, default 0>: {date, tier, items, posts, prompt, indexVersion, stale}; 400 for a bad date or offset, 503 when there is no index and the build failed (no MCP tool)",
    gate: requireFeature("onThisDay"),
    handler: async (c) => ok(await c.onThisDay.get(c.query)),
  },
  {
    name: "onthisday.hide", method: "POST", path: "/onthisday/hide", summary: "Hide an on-this-day item {itemId} (evt:<handle> or birth:<gramps id>): 204; an admin, or a member who is one of the item's people; 403 otherwise, 404 for an admin and an unknown id (no MCP tool)",
    gate: requireFeature("onThisDay"),
    handler: async (c) => { await c.onThisDay.hide(c.body.itemId); return ok(undefined, 204); },
  },
  {
    name: "onthisday.unhide", method: "DELETE", path: "/onthisday/hide/:itemId", summary: "Show a hidden on-this-day item again: 204, idempotent; an admin, or a member who is one of the item's people (no MCP tool)",
    gate: requireFeature("onThisDay"),
    handler: async (c) => { await c.onThisDay.unhide(c.params.itemId); return ok(undefined, 204); },
  },
  // Life state (HFY-TSK-426, HFY-ISS-031; rulings P5-R4 and P5-R5), dark until lifeStateV1 is on (or the caller is uat). DISPLAY ONLY: the activity evidence behind "living" and
  // "status unknown" and the admin's "confirmed living" mark. Session routes with no MCP tool and no policy row. The remove route is lifeState.unconfirm, never *.delete.
  {
    name: "lifeState.get", method: "GET", path: "/life-state", summary: "The life-state display data: {asOf, evidence: [{person (Gramps ID), at (YYYY-MM-DD)}] (activity in the last 24 months), confirmed: [{person, at}] (permanent confirmed-living marks, those of a person with no death recorded), deceased: [{person, at}] (permanent confirmed-deceased marks)}; never an email or an account id (no MCP tool)",
    gate: requireFeature("lifeStateV1"),
    handler: async (c) => ok(await c.lifeState.get()),
  },
  {
    name: "lifeState.confirm", method: "POST", path: "/life-state/confirm", summary: "Admins only (an alias of mark living): mark a person confirmed living {person (Gramps ID), at? (a past YYYY-MM-DD or UTC timestamp, default now)}: 200 {person, at}; renews an existing mark; 409 has_death_date, 403 forbidden, 400 validation, 404 not_found (no MCP tool)",
    gate: requireFeature("lifeStateV1"),
    handler: async (c) => ok(await c.lifeState.confirm(c.body)),
  },
  {
    name: "lifeState.mark", method: "POST", path: "/life-state/mark", summary: "Admins only: set a permanent mark {person (Gramps ID), state: living | deceased | none}: 200 {person, state, at} (none removes either mark, at null); a deceased mark on a person with a recorded death is 200 {state: unchanged, reason: has_death_date}; 409 has_death_date for a living mark on one; 403 forbidden, 400 validation, 404 not_found, 503 unavailable (no MCP tool)",
    gate: requireFeature("lifeStateV1"),
    handler: async (c) => ok(await c.lifeState.mark(c.body)),
  },
  {
    name: "lifeState.bulk", method: "POST", path: "/life-state/bulk", summary: "Admins only: mark many people {state: living | deceased, ids: [Gramps IDs, at most 500]}: 200 {updated, unchanged, hasDeath, unknown: [ids], invalid: [strings], total}; 413 too_large, 422 empty, 400 validation, 403 forbidden, 503 unavailable (no MCP tool)",
    gate: requireFeature("lifeStateV1"),
    handler: async (c) => ok(await c.lifeState.bulk(c.body)),
  },
  {
    name: "lifeState.unconfirm", method: "DELETE", path: "/life-state/confirm/:person", summary: "Admins only (an alias of mark none): remove a person's mark, either state: 204, idempotent; 403 forbidden (no MCP tool)",
    gate: requireFeature("lifeStateV1"),
    handler: async (c) => { await c.lifeState.unconfirm(c.params.person); return ok(undefined, 204); },
  },
  // The contributions read side (hfy-contrib-read-api; social.md 7.5), dark until contribV1 is on (or the caller is uat). No `mcp` member and
  // no policy row. contributions.stats and contributions.site share a path: `?author=` picks the first, its absence the second.
  {
    name: "contributions.list", method: "GET", path: "/contributions", summary: "A member's contributions, newest first (author required; cursor, limit 1-50, default 10): hidden events only to the author and admins, events on a post or proposal thread only to viewers who can see it (no MCP tool)",
    gate: requireFeature("contribV1"),
    handler: async (c) => ok(await c.contrib.list(c.query.author, { cursor: c.query.cursor || undefined, limit: c.query.limit })),
  },
  {
    name: "contributions.stats", method: "GET", path: "/contributions/stats", summary: "A member's contribution counters (?author=; zeros for an unknown member; no MCP tool)",
    gate: requireFeature("contribV1"), when: (q) => Boolean(q.author),
    handler: async (c) => ok(await c.contrib.stats(c.query.author)),
  },
  {
    name: "contributions.site", method: "GET", path: "/contributions/stats", summary: "The site's contribution total and the feed line (without ?author=): line is null when no window reaches 3 (no MCP tool)",
    gate: requireFeature("contribV1"), when: (q) => !q.author,
    handler: async (c) => ok(await c.contrib.site()),
  },
  // Record follows (hfy-record-subs-api; social.md section 6, R-12), dark until recordSubsV1 is on (or the caller is uat). No `mcp` member and no
  // policy row. The remove route is subscriptions.remove, never *.delete, which the policy glob would read as an admin step-up action.
  // subscriptions.get and subscriptions.list share a path: `?subject=` picks the first, its absence the second.
  {
    name: "subscriptions.get", method: "GET", path: "/subscriptions", summary: "Am I following ?subject=person:<id>? {subject, subscribed} (no MCP tool)",
    gate: requireFeature("recordSubsV1"), when: (q) => q.subject !== undefined,
    handler: async (c) => ok(await c.subscriptions.get(c.query.subject)),
  },
  {
    name: "subscriptions.list", method: "GET", path: "/subscriptions", summary: "The pages I follow, newest first (cursor, limit 1-100, default 25): {items: [{subject, created_at}], cursor} (no MCP tool)",
    gate: requireFeature("recordSubsV1"), when: (q) => q.subject === undefined,
    handler: async (c) => ok(await c.subscriptions.list({ cursor: c.query.cursor || undefined, limit: c.query.limit })),
  },
  {
    name: "subscriptions.put", method: "PUT", path: "/subscriptions/person/:id", summary: "Follow a person's page, idempotent (400 self_subscribe for your own page, 404 for an unknown person; no MCP tool)",
    gate: requireFeature("recordSubsV1"),
    handler: async (c) => ok(await c.subscriptions.put(c.params.id)),
  },
  {
    name: "subscriptions.remove", method: "DELETE", path: "/subscriptions/person/:id", summary: "Unfollow a person's page, idempotent: 204 (no MCP tool)",
    gate: requireFeature("recordSubsV1"),
    handler: async (c) => { await c.subscriptions.remove(c.params.id); return ok(undefined, 204); },
  },
  {
    name: "comments.list", method: "GET", path: "/comments", summary: "List comments on a subject, oldest first by default or order=desc for newest first (cursor, bound to its order), with reactions",
    handler: async (c) => {
      const subject = need(c.query.subject, "subject");
      await mediaThread(c, subject);
      return ok(await c.comments.list(subject, { cursor: c.query.cursor || undefined, limit: c.query.limit ? Number(c.query.limit) : undefined, ...(c.query.order ? { order: c.query.order } : {}) })); // empty thread => empty list
    },
  },
  {
    name: "comments.create", method: "POST", path: "/comments", summary: "Create a comment or reply (parentId) on a subject; with commentPhotosV1 on, up to 4 attachments from POST /uploads purpose comment (a photo-only comment may have an empty body)",
    handler: async (c) => {
      await mediaThread(c, c.body.subject);
      if (c.body.attachments !== undefined) await commentPhotos(c);
      return ok(await c.comments.create(need(c.body.subject, "subject"), { body: c.body.body, ...(c.body.parentId ? { parentId: c.body.parentId } : {}), ...(c.body.attachments !== undefined ? { attachments: c.body.attachments } : {}) }), 201);
    },
  },
  {
    name: "comments.update", method: "PATCH", path: "/comments/:id", summary: "Edit your own comment (subject in body or query)",
    handler: async (c) => {
      await mediaThread(c, c.body.subject ?? c.query.subject);
      if (c.body.attachments !== undefined) await commentPhotos(c);
      return ok(await c.comments.edit(need(c.body.subject ?? c.query.subject, "subject"), c.params.id, { body: c.body.body, ...(c.body.attachments !== undefined ? { attachments: c.body.attachments } : {}) })); // photos can be removed, never added
    },
  },
  {
    name: "comments.delete", method: "DELETE", path: "/comments/:id", summary: "Delete your own comment; admins any (?subject=, optional ?reason=)",
    handler: async (c) => { await mediaThread(c, c.query.subject); await c.comments.delete(need(c.query.subject, "subject"), c.params.id, c.query.reason ? { reason: c.query.reason } : {}); return ok(undefined, 204); },
  },
  {
    name: "comments.react", method: "POST", path: "/comments/:id/react", summary: "Set or toggle your single emoji reaction on a comment",
    handler: async (c) => { await mediaThread(c, c.body.subject ?? c.query.subject); return ok(await c.comments.react(need(c.body.subject ?? c.query.subject, "subject"), `comment:${c.params.id}`, c.body.emoji)); },
  },
  // hfy-graduate-api (R-02; social.md section 10): an admin adds a comment photo to a person's gallery. Dark until graduateV1 is on (or the caller is uat).
  // No MCP tool and no policy row. The reserve, copy, apply and finalize phases run under the key graduate:<comment>:<attachment> (src/graduate.js).
  {
    name: "comments.graduate", method: "POST", path: "/comments/:id/attachments/:aid/graduate",
    summary: "Admins only: add a comment photo to a person's gallery {subject, person, title? (200), description? (500)}: 201 {media: {handle, gramps_id?}, person, state: done}, 200 when already done for that person; 409 already_graduated | graduation_pending | moderated, 400 with the pointer when validation refuses, 503 store_not_seeded | sync_unavailable | graduate_copy_failed (no MCP tool)",
    gate: requireFeature("graduateV1"),
    handler: async (c) => {
      const r = await c.graduation.graduate(c.actor, { subject: c.body.subject ?? c.query.subject, commentId: c.params.id, aid: c.params.aid, person: c.body.person, title: c.body.title, description: c.body.description });
      return ok(r.body, r.status);
    },
  },
  // hfy-moderation-api-core (R-32; social.md 11.5): an admin hides or unhides a post, a comment or one photo, and reads the queue. Dark until moderationV1 is on
  // (or the caller is uat). No `mcp` member and no policy row: both routes stay off MCP in v1. hfy-moderation-ask-api adds request_changes and ask (a note of 1 to 1000
  // characters); the record kinds (note, mediaref, media; HFY-TSK-216) also need moderationRecordsV1 and answer 422 unsupported_target while it is off.
  {
    name: "moderation.post", method: "POST", path: "/moderation",
    summary: "Admins only: moderate an item {target: {kind: post, id} | {kind: comment, id, thread} | {kind: photo, parent: {kind: post, id} | {kind: comment, id, thread}, attachment}, action: hide|unhide|request_changes|ask, note (required for request_changes and ask, 1-1000, contact-info guarded; refused for hide and unhide and for a photo), hide? (ask only, default false: true keeps the item hidden), version? (the updated_at or edited_at you saw), reason? (200, private, audit only)}: 200 {target, moderation (null once closed), item (your view)}; the post (all three copies), the MOD# item, the audit entry and the contribution event change in one transaction, and the author gets moderation_hidden, moderation_request or moderation_question (detail = the note) or moderation_unhidden; the author's own effective edit of a request_changes or ask item closes it and the asking admin gets moderation_resolved. 403 forbidden (not an admin), 400 validation | self_moderation, 404 not_found, 409 conflict (stale version), 422 contact_info (the note) | unsupported_target (note, mediaref or media while moderationRecordsV1 is off), 503 busy (no MCP tool). Record targets: {kind: note, handle} | {kind: media, handle} | {kind: mediaref, person, media}: the MOD# overlay (the renderer, the records API, the edit bundle and MCP read it), its audit entry and a marker op that wakes the renderer commit in one transaction, and the page owner (a member) or io (gramps-owner) gets the notice",
    gate: requireFeature("moderationV1"),
    handler: async (c) => {
      const r = await c.moderation.post(c.body);
      return ok(r.body, r.status);
    },
  },
  {
    name: "moderation.list", method: "GET", path: "/moderation",
    summary: "Admins only: the moderation queue, newest first: ?state=open (default) | closed, cursor, limit 1-50 (default 25): {items: [{target, state, hidden, by, at, note?, open, resolved_by?, resolved_at?, author: {id, label}, href}], cursor}; never the private reason (no MCP tool)",
    gate: requireFeature("moderationV1"), handler: async (c) => ok(await c.moderation.list(c.query)),
  },
  // hfy-media-api (HFY-TSK-387-0E; BRD D-39, section 5.10): the Media Browser reads over the record store, the published media index and the post store. Read-only,
  // no MCP tool and no policy row. Dark until mediaBrowserV1 is on (or the caller is uat). Shapes: src/media-browser.js.
  {
    name: "media.list", method: "GET", path: "/media",
    summary: "The Media Browser list: ?section=media|posts|all (default media), filter=all|needs_tags|of_me (default all), person=<gramps_id> (only the photos that person is tagged in, HFY-TSK-408), cursor, limit 1-60 (default 24): {cards: [{mediaId, thumbUrl, width, height, section, tagCount, needsTags, title?, year?, grampsId, addedAt, thumb?}], nextCursor, counts: {media, posts}}; newest first",
    gate: requireFeature("mediaBrowserV1"), handler: async (c) => ok(await c.media.list(c.query)),
  },
  {
    name: "media.get", method: "GET", path: "/media/:id",
    summary: "One media item by gramps_id (or pa-<upload id> for a post photo not yet graduated), with ?section and ?filter for previous/next: {card, imageUrl, description?, origin: gramps|upload|post, originRef?, originBy?, tags: [{personId, mediaId, rect, index, state, person: {displayName}}], version, commentsSubject, previousId, nextId}; every tagged person is named, living or deceased (P4-R37); 404 when not in the person gallery",
    gate: requireFeature("mediaBrowserV1"), handler: async (c) => ok(await c.media.get(c.params.id, c.query)),
  },
  // HFY-TSK-388-0A (BRD D-05, D-09, D-11, D-12, D-34; ruling P4-R26): member web uploads. Behind the feature gate: the portrait route needs portraitV1; the commit decides by purpose (item: mediaAddV1, portrait: portraitV1), 404 while the relevant flag is off. No MCP tool, no policy row.
  // A refusal of the bytes answers 400 photo_has_location (the R-18 guard, upload-guard.js). Shapes and rules: src/web-upload.js.
  {
    name: "mediaUpload.commit", method: "POST", path: "/media/uploads",
    summary: "Commit pending photo uploads {items: [{uploadId, purpose: portrait|item, subject, title?, year?, about?, description?}]} (1-10): each graduates to a Gramps Media with the Tag hfy-web-upload and the Attributes hfy:source=upload and hfy:added-by; purpose item also appends a MediaRef to the subject (your own page now, another person's as a proposal): 200 {items: [{uploadId, mediaId, purpose, state: graduated|applied|pending-proposal, proposal?}]}; 400 photo_has_location | upload_missing | validation, 404, 422 unsupported_type | too_large, 503. Idempotent per upload.",
    // Dark unless either flag is on; then the flag follows each item's purpose (portrait: portraitV1, item: mediaAddV1), so portraitV1 alone is enough for a portrait commit.
    gate: requireAnyFeature(["portraitV1", "mediaAddV1"]),
    handler: async (c) => { await webCommitFlags(c, c.body?.items); return ok(await c.webUpload.commit(c, c.body)); },
  },
  {
    name: "mediaUpload.portrait", method: "POST", path: "/media/portrait",
    summary: "Set a person's portrait {personId, mediaId, crop: [x1, y1, x2, y2] whole percent | null}: one submission that adds the MediaRef with the crop (null for the full frame) and moves it to index 0; the previous portrait stays behind it. Your own page saves now, another person's becomes a proposal: 200 {state: applied|pending-proposal, tags: [{personId, mediaId, rect, index, state}], proposal?}. Tagged-photo variant {person, mediaId, rect: [x1, y1, x2, y2] whole percent | null} (instead of personId and crop) for a photo that already exists: it must be visible to members (404) and that person must be tagged in it (403 not_tagged); an identical MediaRef is moved to index 0 instead of repeated; no Media is created.",
    gate: requireFeature("portraitV1"), handler: async (c) => ok(await c.webUpload.portrait(c, c.body)),
  },
  {
    name: "posts.list", method: "GET", path: "/posts", summary: "List posts newest first (cursor; filters type, author, subject, visibility)",
    handler: async (c) => {
      const filter = {};
      for (const k of ["subject", "type", "author", "visibility"]) if (c.query[k]) filter[k] = c.query[k];
      return ok(await c.content.list({ cursor: c.query.cursor || null, limit: c.query.limit ? Number(c.query.limit) : undefined, ...(Object.keys(filter).length ? { filter } : {}) }));
    },
  },
  { name: "posts.get", method: "GET", path: "/posts/:id", summary: "Get one post", handler: async (c) => ok(await c.content.get(c.params.id)) },
  {
    name: "posts.create", method: "POST", path: "/posts", summary: "Create a post: a draft, or published at once with visibility:\"published\"",
    handler: async (c) => {
      const post = await c.content.createDraft({ type: c.body.type, visibility: c.body.visibility, subject: c.body.subject, title: c.body.title, body: c.body.body, attachments: c.body.attachments });
      if (post.visibility === "published") await c.afterPublished(post); // never fails the committed write
      if (post.visibility === "published") await c.graduatePostPhotos(post); // postGraduateV1 (featureOn for the author), off by default; never fails the committed write
      return ok(post, 201);
    },
  },
  {
    name: "posts.update", method: "PATCH", path: "/posts/:id", summary: "Edit your own post",
    handler: async (c) => {
      const post = await c.content.update(c.params.id, { title: c.body.title, subject: c.body.subject, body: c.body.body, attachments: c.body.attachments });
      if (post.visibility === "published" && c.body.attachments !== undefined) await c.graduatePostPhotos(post); // photos added to a published post
      return ok(post);
    },
  },
  {
    name: "posts.visibility", method: "POST", path: "/posts/:id/visibility", summary: "Publish, withdraw or return a post to draft",
    handler: async (c) => {
      const before = await c.content.get(c.params.id);
      const after = await c.content.setVisibility(c.params.id, c.body.visibility);
      if (before.visibility !== "published" && after.visibility === "published") await c.afterPublished(after);
      if (after.visibility === "published") await c.graduatePostPhotos(after); // each photo once: the marker makes a republish a no-op
      return ok(after);
    },
  },
  {
    name: "posts.delete", method: "DELETE", path: "/posts/:id", summary: "Delete your own post (admins: any)",
    handler: async (c) => { await c.content.delete(c.params.id); await c.afterPostDeleted(c.params.id); return ok(undefined, 204); },
  },
  {
    name: "uploads.presign", method: "POST", path: "/uploads", summary: "Presigned S3 PUT for a photo (purpose post, the default: jpeg/png/webp/heic at uploads/posts/<ulid>/photo.<ext>; purpose comment: jpeg/png/webp at uploads/comments/<ulid>/photo.<ext>, needs commentPhotosV1), <= 10 MB, name chosen by the server, bound to you for 24 h; returns {uploadUrl, publicUrl, headers} (send headers exactly: Content-Type is signed)",
    handler: async (c) => {
      if (c.body.purpose === "comment") await commentPhotos(c); // purpose comment: uploads/comments/<ulid>/photo.<ext>, jpeg/png/webp only
      const webFlag = c.body.purpose === "portrait" ? "portraitV1" : c.body.purpose === "item" ? "mediaAddV1" : undefined; // portrait and item: dark until their flag is on
      if (webFlag && !(await c.featureOn(webFlag))) throw new HttpError(404, "not_found", "no such route");
      return ok(await c.uploads.presign(c.actor, { contentType: c.body.contentType, size: c.body.size, purpose: c.body.purpose, subject: c.body.subject }), 201);
    },
  },
  // Notifications: the @io-kit/notify/server handler is mounted under /api/notifications/*.
  { name: "notifications.vapid-public-key", method: "GET", path: "/notifications/vapid-public-key", summary: "VAPID application server key", handler: (c) => c.notifyHandler() },
  { name: "notifications.subscribe", method: "POST", path: "/notifications/subscribe", summary: "Register a push subscription", handler: (c) => c.notifyHandler() },
  { name: "notifications.unsubscribe", method: "DELETE", path: "/notifications/subscribe", summary: "Remove a push subscription", handler: (c) => c.notifyHandler() },
  { name: "notifications.preferences.get", method: "GET", path: "/notifications/preferences", summary: "Read notification preferences", handler: (c) => c.notifyHandler() },
  // The inbox (hfy-inbox-delivery-api; BRD2 D2-15, D2-28): served by the kit handler, dark until inboxV1 is on (or the caller is uat). No `mcp` member and no policy row.
  { name: "notifications.inbox.list", method: "GET", path: "/notifications/inbox", summary: "List your notification inbox, newest first (filter=unread|all, cursor, limit)", gate: requireFeature("inboxV1"), handler: (c) => c.notifyHandler() },
  { name: "notifications.inbox.count", method: "GET", path: "/notifications/inbox/unread-count", summary: "Count your unread notifications", gate: requireFeature("inboxV1"), handler: (c) => c.notifyHandler() },
  { name: "notifications.inbox.read", method: "POST", path: "/notifications/inbox/read", summary: "Mark notifications read: {ids} or {all:true}", gate: requireFeature("inboxV1"), handler: (c) => c.notifyHandler() },
  { name: "notifications.preferences.put", method: "PUT", path: "/notifications/preferences", summary: "Save notification preferences", handler: (c) => c.notifyHandler() },
  // The desktop sync API (HFY-TSK-172; sync.md 7): bearer auth, gramps-owner, behind SYNC_API_ENABLED. Defined in src/sync/routes.js; the push and pull routes join it.
  ...SYNC_ROUTES,
  // The chat service routes (HFY-TSK-164; chat.md 14.3): `auth: "service"`, the chat Worker's ES256 service JWT and never the session cookie (src/chat.js).
  // No `mcp` member and no policy row, so none is an MCP tool. The switch's check only asks for the service actor: the stack gate is the key list itself
  // (ChatServicePublicKeys), and an empty list refuses every token with the 401 of a bad one.
  {
    name: "chat.directory", method: "GET", path: "/chat/directory", auth: "service", summary: "Service only: the chat directory {version, generated_at, members: [{id, label}]} (allowlist members, labels never emails; cached 5 minutes); 401 without a valid service token, 503 when the allowlist is unreadable",
    gate: CHAT_GATE, handler: async (c) => ok(await c.chat.directory()),
  },
  {
    name: "chat.push", method: "POST", path: "/chat/push", auth: "service", summary: "Service only: {items: [{recipient, conv, seq, actor}]} (1 to 50): one notification each, with a title and a navigate URL, never message text, only for recipients who turned chat texts on; 200 {sent, skipped, disabled?}",
    gate: CHAT_GATE, handler: async (c) => ok(await c.chat.push(c.body)),
  },
  {
    name: "chat.archive", method: "POST", path: "/chat/archive", auth: "service", summary: "Service only: mirror a conversation {conv, members, msgs} (at most 100 messages) into CHAT#<conv> items, idempotently and without a ttl; 200 {stored (newly written), received, through_seq}; seq above conv.last_seq is 400",
    gate: CHAT_GATE, handler: async (c) => ok(await c.chat.archive(c.body)),
  },
  // The read-only records API (HFY-TSK-175; sync.md 7.2, BRD2 D2-34): the stored, redacted object through publishView and applyModOverlay, behind
  // the HFY_EDITING switch (admins and a member's own record excepted). No `mcp` member. by-id is listed first.
  {
    name: "records.byGrampsId", method: "GET", path: "/records/Person/by-id/:gramps_id", summary: "A person by gramps_id: {class, handle, gramps_id, version, obj} with ETag \"v<version>\"; read-only, year-only non-birth dates and no hidden items for non-admins. An id retired by a merge or renumber answers {mergedInto: <live id>} (an alias chain is followed, at most 8 links) and 404 when no live person is at its end (no MCP tool)",
    gate: recordsGate(), handler: recordByGrampsId,
  },
  {
    name: "records.get", method: "GET", path: "/records/:class/:handle", summary: "One record by class and handle: {class, handle, gramps_id, version, obj} with ETag \"v<version>\"; 404 for a tombstone or unknown handle (no MCP tool)",
    gate: recordsGate(), handler: recordGet,
  },
  // The editing API core (HFY-TSK-182; editing.md 7.2): the edit bundle and the schema route, behind HFY_EDITING (404 for everyone while it is off).
  // The schema route is listed first so /edit/schema/:cls is not read as /edit/:cls/:ref. edit.get is the MCP tool hfy_records_get (HFY-TSK-211); the schema route is not a tool.
  {
    name: "edit.schema", method: "GET", path: "/edit/schema/:cls", summary: "The generated JSON Schema of one editable class: {class, schema, sha256, schemaHash}; 404 for a class with no schema (no MCP tool)",
    gate: editingGate(), handler: schemaGet,
  },
  {
    name: "edit.get", method: "GET", path: "/edit/:cls/:ref", summary: "The edit bundle for a record (ref = gramps_id or h:<handle>): {key, version, etag, obj, related, relation, viewer, policy, pending, customTypes, schemaHash}, through publishView and applyModOverlay; pending[] only what the viewer may see (MCP tool hfy_records_get)",
    gate: editingGate(), handler: bundleGet,
  },
  // POST /api/changes (HFY-TSK-183; editing.md 7.3): direct groups and a proposal in one transaction, or a dry-run plan. Behind HFY_EDITING like the
  // routes above. MCP tool hfy_changes_submit (policy agentMode dry_run, HFY-TSK-211).
  {
    name: "changes.post", method: "POST", path: "/changes", summary: "Submit EditOps {target, base_versions, ops, note?, route?: auto|review (admins), dry_run?} with an Idempotency-Key header (not for dry_run): the direct groups save now and the rest becomes one proposal, all in one transaction; 201 {applied: {versions, undo}|null, proposal|null, summary}, or 200 {plan: {direct, review}, warnings, errors} for dry_run (MCP tool hfy_changes_submit)",
    gate: editingGate(), handler: changesPost,
  },
  // GET /api/life-dates (HFY-TSK-388-0D, ruling P4-R29): the coarse precision classes of one person's Birth and Death dates for the Life dates island. No MCP tool.
  {
    name: "lifeDates.get", method: "GET", path: "/life-dates", summary: "The coarse precision of a person's birth and death dates, ?target=Person:<handle>: 200 {birth: {class, year}, death: {class, year}, livingByRule, sharedEvent: {birth, death}} where class is none|year|about|precise and year is the year or null (a precise date gives its year only, never a month, day, range, text or calendar); livingByRule is true when the person has no death reference; sharedEvent says another person references that event. Read-only, private, not cached; 400 validation (target), 404 not_found (no editing, no such or hidden person) (no MCP tool)",
    gate: editingGate(), handler: lifeDatesGet,
  },
  // POST /api/life-dates (HFY-TSK-387-0F; BRD D-17..D-28): the simplified Born and Died years compiled into the suggestion POST /api/changes would take. No MCP tool.
  {
    name: "lifeDates.post", method: "POST", path: "/life-dates", summary: "Suggest a person's birth and death years {target: Person:<handle>, birth?: {year, about?}, death?: {year, about?} | {unknown: true}, confirm?, base_versions?, dry_run?} with an Idempotency-Key header (not for dry_run): year only (1600 to this year, died not before born), never a day or month. Always one suggestion for an admin to approve (an admin's own included); an approved row updates the Birth or Death on file or adds one, with a citation on the shared member-contributions source. 201 {applied: null, proposal, summary, marks_deceased, rows: {birth?, death?}} where a row is {status: proposed|unchanged|precise_on_file|shared_event, action?: create|update, current?: {year, about?}}; 200 with proposal null and unchanged true when no row needs a suggestion (a more exact date on file is never overwritten); 200 {confirm_needed: true, reason: lifespan_over_120, lifespan} (nothing saved) until the request is resent with confirm true; 200 {plan, summary, marks_deceased, rows} for dry_run; 400 validation (errors[].code year_range, death_before_birth, unknown_field), 404 not_found, 409 version_conflict, 422 from the privacy guard (no MCP tool)",
    gate: editingGate(), handler: lifeDatesPost,
  },
  // Admin web deletes and the possible-duplicate queue (HFY-TSK-295; Q2-15 per the decision-sheet default, pending io's recorded answer; review IF-03). Dark until the adminDelete flag is on (or the caller is uat) AND
  // HFY_EDITING is on; then a member is 403 not_allowed. A delete is compiled to EditOps and takes the /api/changes pipeline (step-up within 900 s, the
  // delete/withdraw budget, ID retirement). The queue is read-only. No MCP tool: deleting is a human action in the site UI.
  {
    name: "adminDeletes.post", method: "POST", path: "/admin/deletes", summary: "Delete records, admins only: {targets: [Class:handle] (Person, Family, Event, Place, Source, Citation or Media, up to 10), base_versions, remove_references?: boolean, dry_run?} with an Idempotency-Key header (not for dry_run): a Source takes its Citations, a Person or Family takes an Event nothing else uses and a Person takes a Family left empty; other records that point at the deleted ones are cleaned in the same batch when remove_references is true, else 409 still_referenced {referrers}; 201 {applied: {versions, deleted}, proposal: null, summary}, or 200 {plan: {delete, update, retired_ids, objects}, budget, summary, warnings} for dry_run; 403 not_allowed (a member), 401 step_up_required (sign in within 900 s), 403 delete_budget (more than 10 deletes, or 5 % of the records, in 24 hours: a hard cap on the web), 409 cannot_delete_account_person (the admin's own person, or any member's or admin's), 409 version_conflict, 413 too_large (more than 24 records); a Person's gramps_id is retired for ever (no MCP tool)",
    gate: requireFeature("adminDelete"), handler: adminDeletesPost,
  },
  {
    name: "adminDuplicates.list", method: "GET", path: "/admin/duplicates", summary: "The possible-duplicate queue, admins only: pairs of people the duplicate matcher thinks may be one person, best first, for a merge in Gramps on the desktop: ?limit=1-100 (default 50), cursor: {items: [{a, b, score}], cursor, total}, each side {key, gramps_id, displayName, lifespan}; read-only, writes no record (no MCP tool)",
    gate: requireFeature("adminDelete"), handler: adminDuplicatesList,
  },
  // The relationship wizard's routes (HFY-TSK-210; editing.md 8.2): an intent is compiled to EditOps. Preview writes nothing; a submit is a proposal of
  // kind "relationship" for a member and, for an admin on route auto, applied through applyBatch(). Behind HFY_EDITING. No MCP tool.
  {
    name: "relationships.preview", method: "POST", path: "/relationships/preview", summary: "Preview a relationship intent {intent: parents|children|spouse|unlink, confirmDistinct?}: 200 {ops, base_versions, read_versions, summary[], warnings[], duplicates[], followUps[], destructive, already_recorded, route}; nothing is written (no MCP tool)",
    gate: editingGate(), handler: relationshipsPreview,
  },
  {
    name: "relationships.post", method: "POST", path: "/relationships", summary: "Submit a relationship intent {intent, confirmDistinct, note?, route?: auto|review (admins)} with an Idempotency-Key header: a member always gets 201 {proposal} (kind relationship, storing the intent and the compiled ops); an admin on route auto gets 201 {applied}; 422 unconfirmed_duplicate until every flagged new:<n> is in confirmDistinct, 422 cycle | too_many_children | contact_info, 409 already_recorded (no MCP tool)",
    gate: editingGate(), handler: relationshipsPost,
  },
  // The proposal store (HFY-TSK-184; editing.md 7.4): lists, one proposal, amend, withdraw. Behind HFY_EDITING like the routes above. Decide is
  // proposal-decision-api's; only list and get are MCP tools (HFY-TSK-211); there is no decide, amend or withdraw tool (DEC-E5). A proposal outside the viewer's
  // visibility set is 404 (the proposer, admins and the owners of the targeted pages see it), and view=queue is 403 for a non-admin.
  {
    name: "proposals.list", method: "GET", path: "/proposals", summary: "List suggestions: ?view=queue (admins, oldest first; pending and stale unless ?state=), mine (newest first) or about-me (suggestions about your own page or family); state, cursor, limit 1-50 (default 25): {items: ProposalView[], cursor} (MCP tool hfy_proposals_list)",
    gate: editingGate(), handler: proposalsList,
  },
  {
    name: "proposals.get", method: "GET", path: "/proposals/:id", summary: "One suggestion as a ProposalView (can, stale) plus rebase {status: current|clean|conflict, conflicts}; 404 outside the proposer, admins and the owners of the targeted pages (MCP tool hfy_proposals_get)",
    gate: editingGate(), handler: proposalsGet,
  },
  {
    name: "proposals.amend", method: "PATCH", path: "/proposals/:id", summary: "The proposer amends an open suggestion {ops, base_versions, note?} with If-Match: the etag: rev + 1 and back to pending; 412 precondition_failed carries the fresh view in details.proposal, 409 not_amendable once it is decided or withdrawn, 422 from the privacy guard (no MCP tool)",
    gate: editingGate(), handler: proposalsAmend,
  },
  {
    name: "proposals.withdraw", method: "POST", path: "/proposals/:id/withdraw", summary: "The proposer withdraws an open suggestion, with If-Match: the etag (no MCP tool)",
    gate: editingGate(), handler: proposalsWithdraw,
  },
  // The decision (HFY-TSK-209; editing.md 7.4): an admin approves (rebase and one applyBatch transaction), denies or asks for changes. Behind HFY_EDITING like the
  // routes above. No `mcp` member: approving is a human action in the site UI (DEC-E5), so there is no decide tool.
  {
    name: "proposals.decide", method: "POST", path: "/proposals/:id/decision", summary: "An admin decides a pending or stale suggestion {verdict: approve|deny|needs_changes, reason? (required for deny and needs_changes), amend?: {ops, base_versions}} with If-Match: the etag and an Idempotency-Key: approve rebases onto the page as it is now and commits the records, the proposal, the audit and the proposer's credit in one transaction; 200 {proposal, applied?: {versions}}; 403 not_admin, 401 step_up_required (a destructive approval needs a sign-in within 900 s), 409 rebase_conflict (the suggestion is now stale), 409 invalid_state, 412 precondition_failed (details.proposal is the fresh view), 422 from the privacy guard (no MCP tool)",
    gate: editingGate(), handler: proposalsDecide,
  },
  // The access-request admin API (HFY-TSK-141, surf-access-admin-api; surfaces.md 7.4), dark until the accessRequests flag is on (or the caller is uat).
  // Once the flag is on (or the caller is uat), the admin routes are 403 not_admin for a member; while it is off they are 404 (dark). Nothing answers with a full requester address, and no route has an MCP tool: approving who may
  // sign in is a human action in the site UI. secondEmails and secondEmail are the member's routes: the member whose account got a second email finds and answers the notice.
  {
    name: "accessRequests.list", method: "GET", path: "/access-requests", summary: "The access-request queue, admins only: ?state=pending (default) | awaiting_record | done, cursor, limit 1-50 (default 25): {items: [{id, state, createdAt, givenNames, maidenSurname, birthYear, birthPlace}], cursor}; no email (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.list(c.actor, c.query)),
  },
  {
    name: "accessRequests.get", method: "GET", path: "/access-requests/:id", summary: "One access request, admins only: {id, state, version, createdAt, email (masked: first character plus domain), form, preview (the Gramps mapping), decision?, hold?, proposalId?} (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.get(c.actor, c.params.id)),
  },
  {
    name: "accessRequests.decide", method: "POST", path: "/access-requests/:id/decision", summary: "Decide a request, admins only: {decision: link, grampsId, version, confirmedOutside: true, allowSecondEmail?} | {decision: new, preview, version, confirmedOutside: true} | {decision: decline, note?, sendNote?, version}: 200 {state, emailSent}; link and new need a sign-in within 900 s (401 step_up_required); 403 owner_only (allowSecondEmail), 409 conflict | already_member | second_email, 422 unknown_person | not_living | contact_info (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.decide(c.actor, c.params.id, c.body, { store: c.store })),
  },
  {
    name: "accessRequests.revokeGrant", method: "POST", path: "/allow-grants/revoke", summary: "End a member's access by their ALLOW# entries, admins only, whatever the age of the request that gave it: {sub (Gramps ID), confirmedOutside: true, reason?}: 200 {revoked: [{email: masked}]}; needs a sign-in within 900 s; 404 no active grant (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.revokeGrant(c.actor, c.body)),
  },
  {
    name: "accessRequests.revoke", method: "POST", path: "/access-requests/:id/revoke", summary: "End the access a request gave, admins only: {version, confirmedOutside: true, reason?}: 200 {state: revoked}; needs a sign-in within 900 s (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.revoke(c.actor, c.params.id, c.body)),
  },
  {
    name: "accessRequests.resendNotice", method: "POST", path: "/access-requests/:id/resend-notice", summary: "The owner re-sends the notice of a held second email that never reached the member (memberNotified: false on the link): 200 {state, memberNotified, emailSent, effectiveAt?}; the 72 hours start when a notice is delivered, and the address stays closed until then; needs a sign-in within 900 s (401 step_up_required); 403 owner_only, 409 conflict | already_noticed (no MCP tool)",
    gate: requireFeature("accessRequests"), handler: async (c) => ok(await c.accessRequests.resendNotice(c.actor, c.params.id)),
  },
  // The member's routes are NOT behind the accessRequests flag: a hold that is running must stay answerable if the flag is turned off (the grant takes
  // effect on the clock, so the member's right to object cannot depend on a kill switch). Their gate enforces their own rule instead (secondEmailGate:
  // 401 signed out, a lookup of the held member, 404 for anyone else), and caps.json publishes that rule beside the switch name.
  {
    name: "accessRequests.secondEmails", method: "GET", path: "/second-email", summary: "The member's own second emails on hold that they can still answer: {items: [{id, noticed, until}]} (until is null before the notice is delivered); content-free; 404 for anyone with no second email on hold; available whatever the accessRequests flag says (no MCP tool)",
    gate: secondEmailGate(), handler: async (c) => ok(await c.accessRequests.listSecondEmails(c.actor)),
  },
  {
    name: "accessRequests.secondEmail", method: "POST", path: "/second-email/:id", summary: "The member answers the notice that a second email was allowed on their account: {response: confirm | object}; 404 for anyone but that member, 409 window_closed after 72 hours; available whatever the accessRequests flag says (no MCP tool)",
    gate: secondEmailGate(), handler: async (c) => ok(await c.accessRequests.respondSecondEmail(c.actor, c.params.id, c.body)),
  },
]);

/** Normalizes registry entries (MCP member, auth, write, path matcher). Exported so tests can mount extra routes through the same shape. */
export function defineRoutes(list) {
  return list.map((r) => ({ ...r, ...(MCP[r.name] ? { mcp: MCP[r.name] } : {}), auth: r.auth ?? "session", write: r.method !== "GET", re: new RegExp(`^${r.path.replace(/:[A-Za-z_]+/g, "([^/]+)")}$`), keys: [...r.path.matchAll(/:([A-Za-z_]+)/g)].map((m) => m[1]) }));
}

/**
 * `candidates`: every route whose path matched (any method), so the handler can tell 405 from a dark path that must stay 404.
 * A route may carry `when(query)`: two routes can share a method and path when the query tells them apart (contributions.stats takes
 * `?author`, contributions.site does not). The route list must make the predicates exclusive.
 */
export function matchRoute(method, path, routes = ROUTES, query = {}) {
  const candidates = [];
  for (const r of routes) {
    const m = r.re.exec(path);
    if (!m) continue;
    candidates.push(r);
    if (r.method === method && (!r.when || r.when(query ?? {}))) return { route: r, params: Object.fromEntries(r.keys.map((k, i) => [k, decodeURIComponent(m[i + 1])])), pathMatched: true, candidates };
  }
  return { route: null, pathMatched: candidates.length > 0, candidates };
}

/** Machine-readable capability document (AC2). Generated by scripts/gen-caps.mjs. */
export function buildCaps() {
  return {
    name: API_NAME,
    version: API_VERSION,
    base_path: BASE_PATH,
    auth: {
      scheme: "session-cookie", issuer_env: "SESSION_ISSUER", reads_require_session: true,
      // Routes with auth "sync-bearer" (/api/sync/*) take the desktop client's access token instead of the cookie (src/sync/auth.js).
      sync_bearer: { scheme: "bearer", issuer: SYNC_ISSUER, audience: SYNC_AUDIENCE, client_id: SYNC_CLIENT_ID, group: "gramps-owner", step_up: { amr: "mfa", max_age_seconds: 300 } },
    },
    // Routes with auth "service" (/api/chat/*) take the chat Worker's ES256 service JWT (src/chat.js); keys come from ChatServicePublicKeys.
    service: { scheme: "bearer", alg: "ES256", issuer: CHAT_ISSUER, audience: CHAT_AUDIENCE, subject: CHAT_SUBJECT, max_lifetime_seconds: CHAT_MAX_LIFETIME_SECONDS, keys_env: "CHAT_SERVICE_PUBLIC_KEYS" },
    sync: {
      api_version: 1, enabled_by: "SYNC_API_ENABLED", min_client: DEFAULT_MIN_CLIENT, accepted: { gramps: [...ACCEPTED_GRAMPS], schema: [...DEFAULT_ACCEPTED_SCHEMA] },
      handshake_headers: Object.values(HEADERS), limits: { ...LIMITS },
    },
    subjects: SUBJECT_FORMATS,
    actions: ROUTES.map((r) => ({ name: r.name, method: r.method, path: `${BASE_PATH}${r.path}`, auth: r.auth, write: r.write, summary: r.summary, ...(r.gate ? { gate: describeGate(r.gate) } : {}), ...(r.cookieOwner ? { cookie: "gramps-owner" } : {}) })),
    content: { source: "posts", capabilities: CONTENT_CAPABILITIES, post_types: ["post", "article", "document"], visibilities: ["draft", "published", "withdrawn"] },
    comments: { reactions: "one-emoji-per-principal-per-comment", threading: "parentId (reply)", max_body: 1000, subject_param: "required on PATCH/DELETE/react (query or body)" },
    mcp: { resource: MCP_RESOURCE, tools: ROUTES.filter((r) => r.mcp).map((r) => ({ name: r.mcp.tool, action: r.name, write: r.write })) },
    notifications: { types: NOTIFY_TYPES, default_level: 0 },
    audit: { item: "AUDIT#", fields: ["op", "id", "principal", "at", "before", "after"], ops: ["create", "update", "delete", "visibility", "moderate", "links.update", "links.clear", "graduate", "onthisday.hide", "onthisday.unhide"] },
  };
}
