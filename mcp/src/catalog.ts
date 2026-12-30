export type JsonSchemaType = "array" | "object" | "string" | "integer" | "number" | "boolean";

export interface JsonSchema {
  readonly type: JsonSchemaType | readonly ["string", "null"];
  readonly items?: JsonSchema;
  readonly minItems?: number;
  readonly maxItems?: number;
  readonly uniqueItems?: boolean;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly required?: readonly string[];
  readonly oneOf?: readonly { readonly required: readonly string[] }[];
  readonly additionalProperties?: boolean;
  readonly properties?: Readonly<Record<string, JsonSchema>>;
}

export interface ToolAnnotations {
  readonly readOnlyHint: boolean;
  readonly destructiveHint: boolean;
  readonly idempotentHint: boolean;
  readonly openWorldHint: boolean;
}

export type HttpMethod = "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
export type AuthRequirement = "none" | "manage" | "delivery" | "preview";
export type ToolRequestKind = "json" | "query" | "binary-upload" | "binary-download";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly operationId: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly auth: AuthRequirement;
  readonly requestKind?: ToolRequestKind;
  readonly pathParams?: readonly string[];
  readonly queryParams?: readonly string[];
  readonly inputSchema: JsonSchema;
  readonly annotations: ToolAnnotations;
}

export interface ResourceDefinition {
  readonly uri: string;
  readonly name: string;
  readonly description: string;
  readonly mimeType: "application/json";
}

export const SCOPE_KINDS = ["space", "entry", "folder"] as const;

export const POLICY_ACTIONS = [
  "admin",
  "view_draft",
  "create",
  "edit_own",
  "edit_any",
  "move",
  "delete",
  "publish",
  "review",
  "preview",
  "media",
  "audit",
] as const;

export const TARGET_ACTIONS = ["admin", "view_draft", "media"] as const;

export const GRANT_SUBJECTS = ["principal", "group"] as const;

export const VARIANT_PRESETS = ["thumb", "card", "hero"] as const;

const EMPTY_OBJECT_SCHEMA: JsonSchema = {
  type: "object",
  properties: {},
  required: [],
  additionalProperties: false,
};

const SCOPE_SCHEMA: JsonSchema = {
  type: "object",
  description: "Target policy scope (Space, Entry, or asset folder).",
  required: ["kind", "id"],
  additionalProperties: false,
  properties: {
    kind: {
      type: "string",
      enum: SCOPE_KINDS,
      description: "Scope kind: space, entry, or folder.",
    },
    id: {
      type: "string",
      minLength: 1,
      description: "Target identifier within the authenticated Space.",
    },
  },
};

const READ_ONLY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const MUTATING_NON_DESTRUCTIVE_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: false,
};

const MUTATING_POLICY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
};

const ASSET_ID: JsonSchema = { type: "string", minLength: 1, maxLength: 128, description: "Asset ID in this Space." };
const VALIDATOR: JsonSchema = { type: "string", minLength: 1, maxLength: 1024, description: "Quoted ETag from result._meta.etag." };
const ENTRY_ID: JsonSchema = { type: "string", minLength: 1, maxLength: 128, description: "Entry ID in the authenticated Space." };
const LOCALE_CODE: JsonSchema = { type: "string", minLength: 1, maxLength: 255, description: "BCP 47 language tag." };
const LOCALE_QUERY: Record<string, JsonSchema> = {
  locale: { ...LOCALE_CODE, description: "Enabled locale. Defaults to the Space default." },
  fallback: { type: "boolean", description: "Follow the configured chain to a visible publication. Defaults to false." },
};
const DISCUSSION_BODY: JsonSchema = {
  type: "string", minLength: 1, maxLength: 4000, description: "Nonblank plain text up to 4000 UTF-8 bytes.",
};
const THREAD_ID: JsonSchema = { type: "string", minLength: 1, maxLength: 128 };
const DISCUSSION_GUARD: JsonSchema = {
  type: "object", required: ["id", "thread_id", "expected_version"], additionalProperties: false,
  properties: {
    id: ENTRY_ID, thread_id: THREAD_ID,
    expected_version: { type: "integer", minimum: 1, description: "Current thread version including replies." },
  },
};
const SCHEDULE_TIME: JsonSchema = { type: "integer", minimum: 0, maximum: 9223372036854, description: "UTC Unix milliseconds." };
const LEASE_GENERATION: JsonSchema = { type: "string", minLength: 1, maxLength: 128, description: "Opaque generation returned to the holding session." };
const REVISION_ID: JsonSchema = { type: "string", minLength: 1, maxLength: 128, description: "Revision ID of this Entry." };

const PUBLICATION_INPUT: JsonSchema = {
  type: "object",
  required: ["id", "expected_version", "revision_id"],
  additionalProperties: false,
  properties: {
    id: { type: "string", minLength: 1, description: "Entry ID in the authenticated Space." },
    expected_version: { type: "integer", minimum: 1, description: "Current Entry version." },
    revision_id: { type: "string", minLength: 1, maxLength: 128, description: "Exact revision ID to publish or withdraw." },
  },
};

const REVIEW_ID: JsonSchema = { type: "string", minLength: 1, maxLength: 128 };
const REVIEW_VERSION: JsonSchema = { type: "integer", minimum: 1 };
const REVIEW_MEMBERS: JsonSchema = { type: "array", items: REVIEW_ID, maxItems: 100, uniqueItems: true };
const REVIEW_STAGE: JsonSchema = {
  type: "object",
  description: "Supply 1 to 100 reviewer IDs across both sets.",
  properties: { group_ids: REVIEW_MEMBERS, principal_ids: REVIEW_MEMBERS },
  additionalProperties: false,
};

function reviewPolicyInput(update: boolean): JsonSchema {
  return {
    type: "object",
    required: update ? ["id", "expected_version", "name", "stages"] : ["name", "stages"],
    additionalProperties: false,
    properties: {
      ...(update ? { id: REVIEW_ID, expected_version: REVIEW_VERSION } : {}),
      name: { type: "string", minLength: 1, maxLength: 128 },
      stages: { type: "array", minItems: 1, maxItems: 32, items: REVIEW_STAGE },
    },
  };
}

function reviewAssignmentInput(remove: boolean): JsonSchema {
  return {
    type: "object",
    required: remove ? ["scope", "policy_id", "assignment_id"] : ["scope", "policy_id"],
    additionalProperties: false,
    properties: {
      scope: {
        type: "object", required: ["kind", "id"], additionalProperties: false,
        properties: { kind: { type: "string", enum: ["space", "entry"] }, id: REVIEW_ID },
      },
      policy_id: REVIEW_ID,
      ...(remove ? { assignment_id: REVIEW_ID } : {}),
    },
  };
}

const REVIEW_DECISION: JsonSchema = {
  type: "object",
  required: ["review_id", "expected_version", "stage_index"],
  additionalProperties: false,
  properties: {
    review_id: REVIEW_ID,
    expected_version: { ...REVIEW_VERSION, description: "Current review request version." },
    stage_index: { type: "integer", minimum: 0 },
    reason: { type: "string", maxLength: 1000, description: "Recorded in audit history. Up to 1000 UTF-8 bytes." },
  },
};

const PAGE_INPUT: JsonSchema = {
  type: "object",
  additionalProperties: false,
  properties: {
    limit: { type: "integer", minimum: 1, maximum: 100 },
    offset: { type: "integer", minimum: 0 },
  },
};

export const TOOLS: readonly ToolDefinition[] = [
  {
    name: "sanguine_health",
    description: "Check Sanguine HTTP process liveness without opening storage or requiring credentials.",
    operationId: "health",
    method: "GET",
    path: "/v1/health",
    auth: "none",
    inputSchema: EMPTY_OBJECT_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_current_identity",
    description: "Read the authenticated principal, Space, credential ID, scope and expiry for SANGUINE_API_TOKEN.",
    operationId: "currentIdentity",
    method: "GET",
    path: "/v1/manage/me",
    auth: "manage",
    inputSchema: EMPTY_OBJECT_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_current_spaces",
    description: "List the Space IDs bound to the configured manage bearer credential.",
    operationId: "currentSpaces",
    method: "GET",
    path: "/v1/manage/spaces",
    auth: "manage",
    inputSchema: EMPTY_OBJECT_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_policy_directory",
    description: "Read the Space policy version and paginated principals, groups, members and grants at an administered scope.",
    operationId: "policyDirectory",
    method: "POST",
    path: "/v1/manage/policy/directory",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["scope", "limit", "offset"],
      additionalProperties: false,
      properties: {
        scope: SCOPE_SCHEMA,
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum items per collection page (1 to 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Nonnegative pagination offset.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_effective_capabilities",
    description: "Inspect effective and inherited policy actions for yourself or, as an administrator, another principal.",
    operationId: "effectiveCapabilities",
    method: "POST",
    path: "/v1/manage/policy/capabilities",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["scope", "principal_id"],
      additionalProperties: false,
      properties: {
        scope: SCOPE_SCHEMA,
        principal_id: {
          type: "string",
          minLength: 1,
          description: "Principal ID to inspect.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_policy_targets",
    description: "List accessible target IDs for a scope kind and action after authorization and deduplication.",
    operationId: "policyTargets",
    method: "POST",
    path: "/v1/manage/policy/targets",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["kind", "action", "limit", "offset"],
      additionalProperties: false,
      properties: {
        kind: {
          type: "string",
          enum: SCOPE_KINDS,
          description: "Target kind to list.",
        },
        action: {
          type: "string",
          enum: TARGET_ACTIONS,
          description: "Required action (admin, view_draft, or media).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum target IDs to return (1 to 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Nonnegative pagination offset.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_can_move",
    description: "Check whether the caller has placement permissions to move a source Entry under a destination parent Entry.",
    operationId: "canMove",
    method: "POST",
    path: "/v1/manage/policy/can-move",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["source_id", "destination_id"],
      additionalProperties: false,
      properties: {
        source_id: {
          type: "string",
          minLength: 1,
          description: "Source Entry ID.",
        },
        destination_id: {
          type: "string",
          minLength: 1,
          description: "Destination parent Entry ID.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_edit_group",
    description: "Create a policy group by name (add=true) or delete an empty group by ID (add=false) at an administered scope using optimistic concurrency.",
    operationId: "editGroup",
    method: "POST",
    path: "/v1/manage/policy/groups",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["scope", "version", "add", "value"],
      additionalProperties: false,
      properties: {
        scope: SCOPE_SCHEMA,
        version: {
          type: "integer",
          minimum: 0,
          description: "Expected current Space policy version.",
        },
        add: {
          type: "boolean",
          description: "True to create a group by name, false to delete an empty group by ID.",
        },
        value: {
          type: "string",
          minLength: 1,
          description: "Group name when add=true, or group ID when add=false.",
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_edit_membership",
    description: "Add (add=true) or remove (add=false) a principal in a policy group at an administered scope using optimistic concurrency.",
    operationId: "editMembership",
    method: "POST",
    path: "/v1/manage/policy/members",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["scope", "version", "add", "value"],
      additionalProperties: false,
      properties: {
        scope: SCOPE_SCHEMA,
        version: {
          type: "integer",
          minimum: 0,
          description: "Expected current Space policy version.",
        },
        add: {
          type: "boolean",
          description: "True to add the principal to the group, false to remove.",
        },
        value: {
          type: "object",
          required: ["group_id", "principal_id"],
          additionalProperties: false,
          properties: {
            group_id: {
              type: "string",
              minLength: 1,
              description: "Group ID at the specified scope.",
            },
            principal_id: {
              type: "string",
              minLength: 1,
              description: "Principal ID in the same Space.",
            },
          },
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_edit_grant",
    description: "Grant (add=true) or revoke (add=false) one policy action for a principal or group at an administered scope using optimistic concurrency.",
    operationId: "editGrant",
    method: "POST",
    path: "/v1/manage/policy/grants",
    auth: "manage",
    inputSchema: {
      type: "object",
      required: ["scope", "version", "add", "value"],
      additionalProperties: false,
      properties: {
        scope: SCOPE_SCHEMA,
        version: {
          type: "integer",
          minimum: 0,
          description: "Expected current Space policy version.",
        },
        add: {
          type: "boolean",
          description: "True to grant the action, false to revoke it.",
        },
        value: {
          type: "object",
          required: ["subject", "id", "action"],
          additionalProperties: false,
          properties: {
            subject: {
              type: "string",
              enum: GRANT_SUBJECTS,
              description: "Grant subject kind: principal or group.",
            },
            id: {
              type: "string",
              minLength: 1,
              description: "Principal ID or group ID.",
            },
            action: {
              type: "string",
              enum: POLICY_ACTIONS,
              description: "Policy action to grant or revoke.",
            },
          },
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_folders",
    description: "List media folders authorized for media access in the authenticated Space.",
    operationId: "listFolders",
    method: "GET",
    path: "/v1/manage/folders",
    auth: "manage",
    requestKind: "query",
    queryParams: ["parent_id", "limit", "offset"],
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        parent_id: {
          type: "string",
          minLength: 1,
          description: "Optional parent folder ID filter.",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum folders to return (1 to 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Nonnegative pagination offset.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_create_folder",
    description: "Create a Space-scoped media folder with optional parent_id, authorization checks, and cycle prevention.",
    operationId: "createFolder",
    method: "POST",
    path: "/v1/manage/folders",
    auth: "manage",
    requestKind: "json",
    inputSchema: {
      type: "object",
      required: ["name"],
      additionalProperties: false,
      properties: {
        name: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Folder display name.",
        },
        parent_id: {
          type: "string",
          minLength: 1,
          description: "Optional parent folder ID within the same Space.",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_list_assets",
    description: "List authorized media assets filtered by folder_id, search query q, include_archived, limit, and offset.",
    operationId: "listAssets",
    method: "GET",
    path: "/v1/manage/assets",
    auth: "manage",
    requestKind: "query",
    queryParams: ["folder_id", "q", "include_archived", "limit", "offset"],
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        folder_id: {
          type: "string",
          minLength: 1,
          description: "Optional authorized folder ID filter.",
        },
        q: {
          type: "string",
          maxLength: 256,
          description: "Optional case-insensitive search text across filename, alt_text, and attribution.",
        },
        include_archived: {
          type: "boolean",
          description: "Include archived assets when true (default false).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum assets to return (1 to 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Nonnegative pagination offset.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_upload_asset",
    description: "Upload a private image (PNG, JPEG, WebP) or PDF encoded as base64 into an authorized folder with byte-level MIME verification.",
    operationId: "uploadAsset",
    method: "POST",
    path: "/v1/manage/assets",
    auth: "manage",
    requestKind: "binary-upload",
    queryParams: ["folder_id", "filename", "alt_text", "attribution"],
    inputSchema: {
      type: "object",
      required: ["folder_id", "filename", "content_type", "content_base64"],
      additionalProperties: false,
      properties: {
        folder_id: {
          type: "string",
          minLength: 1,
          description: "Destination folder ID with media permission.",
        },
        filename: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          description: "Display filename (sanitized server-side).",
        },
        content_type: {
          type: "string",
          minLength: 1,
          description: "Declared MIME type (allowed: image/png, image/jpeg, image/webp, application/pdf).",
        },
        content_base64: {
          type: "string",
          minLength: 1,
          description: "Base64-encoded binary file bytes.",
        },
        alt_text: {
          type: "string",
          maxLength: 2000,
          description: "Optional alternative text.",
        },
        attribution: {
          type: "string",
          maxLength: 1000,
          description: "Optional attribution or credit text.",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_get_asset",
    description: "Read metadata for a single authorized media asset by ID.",
    operationId: "getAsset",
    method: "GET",
    path: "/v1/manage/assets/{id}",
    auth: "manage",
    requestKind: "query",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Asset ID within the authenticated Space.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_update_asset",
    description: "Update alt_text, attribution, filename, folder_id, public_release, or focal point coordinates on an active asset guarded by expected version.",
    operationId: "updateAsset",
    method: "PATCH",
    path: "/v1/manage/assets/{id}",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "version"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Asset ID within the authenticated Space.",
        },
        version: {
          type: "integer",
          minimum: 1,
          description: "Expected current asset version for optimistic concurrency.",
        },
        public_release: {
          type: "boolean",
          description: "Permit public delivery while visibly published. Requires folder media and Space publish.",
        },
        alt_text: {
          type: "string",
          maxLength: 2000,
          description: "Updated alternative text.",
        },
        attribution: {
          type: "string",
          maxLength: 1000,
          description: "Updated attribution text.",
        },
        filename: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          description: "Updated display filename (sanitized server-side).",
        },
        folder_id: {
          type: "string",
          minLength: 1,
          description: "Destination folder ID (requires media permission on both source and destination).",
        },
        focal_x: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Normalized horizontal focal point coordinate in [0.0, 1.0] (image assets only).",
        },
        focal_y: {
          type: "number",
          minimum: 0,
          maximum: 1,
          description: "Normalized vertical focal point coordinate in [0.0, 1.0] (image assets only).",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_get_asset_usage",
    description: "List authorized revision references to an asset. Defaults to active draft and published usage.",
    operationId: "getAssetUsage",
    method: "GET", path: "/v1/manage/assets/{id}/usage", auth: "manage", requestKind: "query",
    pathParams: ["id"], queryParams: ["scope", "limit", "offset"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: ASSET_ID, scope: { type: "string", enum: ["active", "historical", "all"] },
        limit: { type: "integer", minimum: 1, maximum: 100 }, offset: { type: "integer", minimum: 0 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_published_asset",
    description: "Read original bytes of a released, publicly referenced asset as base64.",
    operationId: "getPublishedAsset",
    method: "GET", path: "/v1/delivery/assets/{id}", auth: "delivery", requestKind: "binary-download",
    pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: { id: ASSET_ID, if_none_match: VALIDATOR },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_published_asset_variant",
    description: "Read a metadata-stripped derivative of a released, publicly referenced image as base64.",
    operationId: "getPublishedAssetVariant",
    method: "GET", path: "/v1/delivery/assets/{id}/variants/{preset}", auth: "delivery", requestKind: "binary-download",
    pathParams: ["id", "preset"],
    inputSchema: {
      type: "object", required: ["id", "preset"], additionalProperties: false,
      properties: { id: ASSET_ID, preset: { type: "string", enum: VARIANT_PRESETS }, if_none_match: VALIDATOR },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_archive_asset",
    description: "Archive an active media asset guarded by expected version.",
    operationId: "archiveAsset",
    method: "POST",
    path: "/v1/manage/assets/{id}/archive",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "version"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Asset ID within the authenticated Space.",
        },
        version: {
          type: "integer",
          minimum: 1,
          description: "Expected current asset version for optimistic concurrency.",
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_download_asset_content",
    description: "Download authorized raw bytes for a media asset as base64 along with Content-Type and Content-Disposition.",
    operationId: "downloadAssetContent",
    method: "GET",
    path: "/v1/manage/assets/{id}/content",
    auth: "manage",
    requestKind: "binary-download",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Asset ID within the authenticated Space.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_asset_variants",
    description: "List available bounded image transform presets, resolved dimensions, cache status, and URLs for an authorized image asset.",
    operationId: "listAssetVariants",
    method: "GET",
    path: "/v1/manage/assets/{id}/variants",
    auth: "manage",
    requestKind: "query",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Image asset ID within the authenticated Space.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_asset_variant",
    description: "Generate on demand or fetch a cached metadata-stripped derivative image variant as base64 along with Content-Type.",
    operationId: "getAssetVariant",
    method: "GET",
    path: "/v1/manage/assets/{id}/variants/{preset}",
    auth: "manage",
    requestKind: "binary-download",
    pathParams: ["id", "preset"],
    inputSchema: {
      type: "object",
      required: ["id", "preset"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Image asset ID within the authenticated Space.",
        },
        preset: {
          type: "string",
          enum: VARIANT_PRESETS,
          description: "Named transform preset (thumb, card, or hero).",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_entries",
    description: "List authorized child Entries of a parent Entry or the Space root, filtered by view_draft permission before pagination.",
    operationId: "listEntries",
    method: "GET",
    path: "/v1/manage/entries",
    auth: "manage",
    requestKind: "query",
    queryParams: ["parent_id", "include_archived", "limit", "offset"],
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        parent_id: {
          type: "string",
          minLength: 1,
          description: "Optional parent Entry ID within the authenticated Space (defaults to Space root).",
        },
        include_archived: {
          type: "boolean",
          description: "Include archived Entries when true (default false).",
        },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 100,
          description: "Maximum Entries to return (1 to 100).",
        },
        offset: {
          type: "integer",
          minimum: 0,
          description: "Nonnegative pagination offset.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_create_entry",
    description: "Create a typed child Entry with initial immutable draft revision, reference validation, reverse-usage indexing, and audit/outbox event.",
    operationId: "createEntry",
    method: "POST",
    path: "/v1/manage/entries",
    auth: "manage",
    requestKind: "json",
    inputSchema: {
      type: "object",
      required: ["type_key", "slug", "title", "content"],
      additionalProperties: false,
      properties: {
        parent_id: {
          type: "string",
          minLength: 1,
          description: "Optional parent Entry ID within the authenticated Space (defaults to Space root).",
        },
        type_key: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Registered content type key (for example: index, article, page, layout_page, rich_article, linked_article, callout, reusable_article).",
        },
        slug: {
          type: "string",
          minLength: 1,
          maxLength: 128,
          description: "Single path segment slug unique among siblings in the same locale.",
        },
        title: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Display title for the Entry.",
        },
        content: {
          type: "object",
          additionalProperties: true,
          description: "Typed draft content JSON object validated against the content type schema.",
        },
        position: {
          type: "integer",
          minimum: 0,
          description: "Optional zero-based sibling index (defaults to appending at the end).",
        },
        schema_version: {
          type: "integer",
          minimum: 1,
          description: "Optional registered schema version (defaults to the latest registered version for type_key).",
        },
        locale: {
          type: "string",
          minLength: 1,
          maxLength: 255,
          description: "Enabled locale tag (defaults to the parent Entry locale).",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_get_locales", operationId: "getLocales",
    description: "Read the Space locale list and version as a Space administrator.",
    method: "GET", path: "/v1/manage/locales", auth: "manage", requestKind: "query",
    inputSchema: EMPTY_OBJECT_SCHEMA, annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_update_locales", operationId: "updateLocales",
    description: "Replace Space locales and acyclic fallback chains with one enabled default. Disable in-use locales to retire them.",
    method: "PUT", path: "/v1/manage/locales", auth: "manage",
    inputSchema: {
      type: "object", required: ["expected_version", "locales"], additionalProperties: false,
      properties: {
        expected_version: { type: "integer", minimum: 1 },
        locales: {
          type: "array", minItems: 1, items: {
            type: "object", additionalProperties: false, required: ["locale_code", "label", "enabled", "is_default"],
            properties: {
              locale_code: LOCALE_CODE, label: { type: "string", minLength: 1, maxLength: 128 },
              enabled: { type: "boolean" }, is_default: { type: "boolean" },
              fallback_locale_code: { ...LOCALE_CODE, type: ["string", "null"] },
            },
          },
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_translations", operationId: "listTranslations",
    description: "List readable sibling translations and source staleness for this Entry.",
    method: "GET", path: "/v1/manage/entries/{id}/translations", auth: "manage", pathParams: ["id"], requestKind: "query",
    inputSchema: { type: "object", required: ["id"], additionalProperties: false, properties: { id: ENTRY_ID } },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_create_translation", operationId: "createTranslation",
    description: "Copy the readable source draft into a new independent Entry in an enabled locale. Supply the source version.",
    method: "POST", path: "/v1/manage/entries/{id}/translations", auth: "manage", pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id", "expected_version", "locale_code"], additionalProperties: false,
      properties: {
        id: ENTRY_ID, expected_version: { type: "integer", minimum: 1 }, locale_code: LOCALE_CODE,
        slug: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_list_published_entries",
    description: "Browse public Entries by publication time descending and ID ascending. Continue with next_cursor and the same filters. Optional expand (0 to 3) adds a deduplicated included map of up to 50 visible targets across the page.",
    operationId: "listPublishedEntries",
    method: "GET",
    path: "/v1/delivery/entries",
    auth: "delivery",
    requestKind: "query",
    queryParams: ["locale", "fallback", "type", "parent_id", "expand", "limit", "cursor"],
    inputSchema: {
      type: "object", required: [], additionalProperties: false,
      properties: {
        ...LOCALE_QUERY,
        if_none_match: { type: "string", minLength: 1, maxLength: 1024, description: "Optional If-None-Match header. Reuse the quoted ETag from result._meta.etag." },
        type: { type: "string", minLength: 1, maxLength: 64, description: "Exact schema key." },
        parent_id: { ...ENTRY_ID, description: "Return only direct children of this Entry." },
        expand: { type: "integer", minimum: 0, maximum: 3, description: "Reference expansion depth (0 to 3, default 0)." },
        limit: { type: "integer", minimum: 1, maximum: 100, description: "Page size, default 20." },
        cursor: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_resolve_published_entry",
    description: "Read a public Entry by its reserved path in the requested locale. For example, guide//map/ resolves to /guide/map. Optional expand (0 to 3) adds a deduplicated included map.",
    operationId: "resolvePublishedEntry",
    method: "GET",
    path: "/v1/delivery/resolve",
    auth: "delivery",
    requestKind: "query",
    queryParams: ["locale", "fallback", "path", "expand"],
    inputSchema: {
      type: "object", required: ["path"], additionalProperties: false,
      properties: {
        ...LOCALE_QUERY,
        if_none_match: { type: "string", minLength: 1, maxLength: 1024, description: "Optional If-None-Match header. Reuse the quoted ETag from result._meta.etag." },
        path: { type: "string", minLength: 1, maxLength: 2048, description: "Unencoded path, up to 2048 UTF-8 bytes." },
        expand: { type: "integer", minimum: 0, maximum: 3, description: "Reference expansion depth (0 to 3, default 0)." },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_search_published_entries",
    description: "Full-text search across public searchable fields of visible published Entries in the delivery Space, ordered by relevance descending then entry ID ascending. Treats all punctuation and FTS metacharacters strictly as literal text and returns plain-text snippets with highlight offset spans.",
    operationId: "searchPublishedEntries",
    method: "GET",
    path: "/v1/delivery/search",
    auth: "delivery",
    requestKind: "query",
    queryParams: ["locale", "fallback", "q", "type", "limit", "cursor"],
    inputSchema: {
      type: "object", required: ["q"], additionalProperties: false,
      properties: {
        ...LOCALE_QUERY,
        if_none_match: { type: "string", minLength: 1, maxLength: 1024, description: "Optional If-None-Match header. Reuse the quoted ETag from result._meta.etag." },
        q: { type: "string", minLength: 1, maxLength: 256, description: "Required non-whitespace plain-text search query (up to 256 UTF-8 bytes)." },
        type: { type: "string", minLength: 1, maxLength: 64, description: "Optional exact schema key filter." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Page size from 1 to 50, default 20." },
        cursor: { type: "string", minLength: 1, maxLength: 512, description: "Opaque next_cursor from the preceding response." },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_published_entry",
    description: "Read a published Entry with public content only in the configured delivery Space. Optional expand (0 to 3) adds a deduplicated included map.",
    operationId: "getPublishedEntry",
    method: "GET",
    path: "/v1/delivery/entries/{id}",
    auth: "delivery",
    requestKind: "query",
    pathParams: ["id"],
    queryParams: ["locale", "fallback", "expand"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        ...LOCALE_QUERY,
        if_none_match: { type: "string", minLength: 1, maxLength: 1024, description: "Optional If-None-Match header. Reuse the quoted ETag from result._meta.etag." },
        id: { type: "string", minLength: 1, maxLength: 128 },
        expand: { type: "integer", minimum: 0, maximum: 3, description: "Reference expansion depth (0 to 3, default 0)." },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_entry",
    description: "Fetch Entry metadata, authorized tree breadcrumbs, revision pointers, and current draft revision payload.",
    operationId: "getEntry",
    method: "GET",
    path: "/v1/manage/entries/{id}",
    auth: "manage",
    requestKind: "query",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Entry ID within the authenticated Space.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_save_entry_draft",
    description: "Append a new schema-validated immutable draft revision guarded by expected_version without altering published pointers.",
    operationId: "saveEntryDraft",
    method: "PUT",
    path: "/v1/manage/entries/{id}/draft",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "expected_version", "content"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Entry ID within the authenticated Space.",
        },
        expected_version: {
          type: "integer",
          minimum: 1,
          description: "Expected current Entry version for optimistic concurrency.",
        },
        content: {
          type: "object",
          additionalProperties: true,
          description: "Updated typed draft content JSON object validated against the schema.",
        },
        title: {
          type: "string",
          minLength: 1,
          maxLength: 256,
          description: "Optional updated Entry title.",
        },
        slug: {
          type: "string",
          maxLength: 128,
          description: "Optional updated Entry slug.",
        },
        schema_version: {
          type: "integer",
          minimum: 1,
          description: "Optional registered schema version for the Entry type.",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_move_entry",
    description: "Move or reorder an Entry under destination_parent_id at zero-based target position guarded by expected_version.",
    operationId: "moveEntry",
    method: "POST",
    path: "/v1/manage/entries/{id}/move",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "expected_version", "destination_parent_id", "position"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Entry ID to move or reorder.",
        },
        expected_version: {
          type: "integer",
          minimum: 1,
          description: "Expected current Entry version for optimistic concurrency.",
        },
        destination_parent_id: {
          type: "string",
          minLength: 1,
          description: "Destination parent Entry ID in the same Space.",
        },
        position: {
          type: "integer",
          minimum: 0,
          description: "Target zero-based sibling position under destination_parent_id.",
        },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_archive_entry",
    description: "Archive an empty, unpublished, unreferenced Entry guarded by expected_version.",
    operationId: "archiveEntry",
    method: "POST",
    path: "/v1/manage/entries/{id}/archive",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "expected_version"],
      additionalProperties: false,
      properties: {
        id: {
          type: "string",
          minLength: 1,
          description: "Entry ID to archive.",
        },
        expected_version: {
          type: "integer",
          minimum: 1,
          description: "Expected current Entry version for optimistic concurrency.",
        },
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_entry_lease",
    description: "Read edit lease status with view_draft. Only the holding credential sees its generation.",
    operationId: "getEntryLease",
    method: "GET",
    path: "/v1/manage/entries/{id}/lease",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: ENTRY_ID },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_acquire_entry_lease",
    description: "Acquire for 120 seconds or renew the active generation with the same credential. Requires view_draft and edit.",
    operationId: "acquireEntryLease",
    method: "POST",
    path: "/v1/manage/entries/{id}/lease",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: ENTRY_ID, lease_generation: LEASE_GENERATION },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_release_entry_lease",
    description: "Release the active generation with the same credential. Requires view_draft and edit.",
    operationId: "releaseEntryLease",
    method: "DELETE",
    path: "/v1/manage/entries/{id}/lease",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "lease_generation"],
      additionalProperties: false,
      properties: { id: ENTRY_ID, lease_generation: LEASE_GENERATION },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_override_entry_lease",
    description: "Break an active lease with view_draft and admin. Take over when authorized to edit, otherwise clear it. Record an audit event.",
    operationId: "overrideEntryLease",
    method: "POST",
    path: "/v1/manage/entries/{id}/lease/override",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: { id: ENTRY_ID },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_entry_revisions",
    description: "List newest revisions first with draft and publication markers. Pass next_cursor as cursor to continue.",
    operationId: "listEntryRevisions",
    method: "GET",
    path: "/v1/manage/entries/{id}/revisions",
    auth: "manage",
    pathParams: ["id"],
    queryParams: ["limit", "cursor"],
    inputSchema: {
      type: "object",
      required: ["id"],
      additionalProperties: false,
      properties: {
        id: ENTRY_ID,
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 128 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_entry_revision",
    description: "Read a historical Entry snapshot with current field permissions.",
    operationId: "getEntryRevision",
    method: "GET",
    path: "/v1/manage/entries/{id}/revisions/{rev_id}",
    auth: "manage",
    pathParams: ["id", "rev_id"],
    inputSchema: {
      type: "object",
      required: ["id", "rev_id"],
      additionalProperties: false,
      properties: { id: ENTRY_ID, rev_id: REVISION_ID },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_diff_entry_revisions",
    description: "Compare two revisions of the same Entry by stable Part ID and visible field paths.",
    operationId: "diffEntryRevisions",
    method: "GET",
    path: "/v1/manage/entries/{id}/revisions/diff",
    auth: "manage",
    pathParams: ["id"],
    queryParams: ["from", "to"],
    inputSchema: {
      type: "object",
      required: ["id", "from", "to"],
      additionalProperties: false,
      properties: { id: ENTRY_ID, from: REVISION_ID, to: REVISION_ID },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_restore_entry_revision",
    description: "Create a new draft from an earlier revision at the latest schema. Preserve protected fields and publication.",
    operationId: "restoreEntryRevision",
    method: "POST",
    path: "/v1/manage/entries/{id}/revisions/{rev_id}/restore",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id", "rev_id"],
    inputSchema: {
      type: "object",
      required: ["id", "rev_id", "expected_version"],
      additionalProperties: false,
      properties: {
        id: ENTRY_ID,
        rev_id: REVISION_ID,
        expected_version: { type: "integer", minimum: 1, description: "Current Entry version." },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_list_review_policies",
    description: "List current review policies and assignments as Space admin.",
    operationId: "listReviewPolicies",
    method: "GET",
    path: "/v1/manage/review-policies",
    auth: "manage",
    inputSchema: EMPTY_OBJECT_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_create_review_policy",
    description: "Create an ordered policy as Space admin.",
    operationId: "createReviewPolicy",
    method: "POST",
    path: "/v1/manage/review-policies",
    auth: "manage",
    inputSchema: reviewPolicyInput(false),
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_update_review_policy",
    description: "Replace the expected policy version as Space admin and invalidate affected reviews.",
    operationId: "updateReviewPolicy",
    method: "PUT",
    path: "/v1/manage/review-policies/{id}",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: reviewPolicyInput(true),
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_assign_review_policy",
    description: "Assign a policy to an empty Space or Entry anchor with admin there.",
    operationId: "assignReviewPolicy",
    method: "PUT",
    path: "/v1/manage/review-policies/assignments",
    auth: "manage",
    inputSchema: reviewAssignmentInput(false),
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_unassign_review_policy",
    description: "Remove the exact assignment with admin at its scope. The next closest policy applies.",
    operationId: "unassignReviewPolicy",
    method: "DELETE",
    path: "/v1/manage/review-policies/assignments",
    auth: "manage",
    inputSchema: reviewAssignmentInput(true),
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_editorial_actions",
    description: "List editorial actions held anywhere in this Space. Check individual targets separately.",
    operationId: "listEditorialActions",
    method: "GET",
    path: "/v1/manage/policy/editorial-actions",
    auth: "manage",
    inputSchema: EMPTY_OBJECT_SCHEMA,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_review_status",
    description: "Read the current draft review gate with view_draft. Only editors see change reasons.",
    operationId: "getReviewStatus",
    method: "GET",
    path: "/v1/manage/entries/{id}/reviews",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: { id: ENTRY_ID },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_submit_review",
    description: "Submit the exact draft with view_draft and edit permission.",
    operationId: "submitReview",
    method: "POST",
    path: "/v1/manage/entries/{id}/reviews",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: PUBLICATION_INPUT,
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_list_reviews",
    description: "List pending reviews with current stage membership and scoped review permission before pagination.",
    operationId: "listReviews",
    method: "GET",
    path: "/v1/manage/reviews",
    auth: "manage",
    queryParams: ["limit", "offset"],
    inputSchema: PAGE_INPUT,
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_approve_review",
    description: "Approve the current stage with review permission and membership. Authors and submitters cannot approve. Publication remains separate.",
    operationId: "approveReview",
    method: "POST",
    path: "/v1/manage/reviews/{review_id}/approve",
    auth: "manage",
    pathParams: ["review_id"],
    inputSchema: REVIEW_DECISION,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_request_review_changes",
    description: "Require a new draft as a current stage reviewer with review permission.",
    operationId: "requestReviewChanges",
    method: "POST",
    path: "/v1/manage/reviews/{review_id}/request-changes",
    auth: "manage",
    pathParams: ["review_id"],
    inputSchema: REVIEW_DECISION,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_cancel_review",
    description: "Cancel the pending request as a current stage reviewer with review permission.",
    operationId: "cancelReview",
    method: "POST",
    path: "/v1/manage/reviews/{review_id}/cancel",
    auth: "manage",
    pathParams: ["review_id"],
    inputSchema: REVIEW_DECISION,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_audit_events",
    description: "List visible audit summaries newest first. Pass next_cursor as cursor with the same filters to continue.",
    operationId: "listAuditEvents",
    method: "GET",
    path: "/v1/manage/audit",
    auth: "manage",
    queryParams: ["entry_id", "actor_id", "action", "from_ms", "to_ms", "limit", "cursor"],
    inputSchema: {
      type: "object", required: [], additionalProperties: false,
      properties: {
        entry_id: ENTRY_ID,
        actor_id: { type: "string", minLength: 1, maxLength: 128, description: "Principal ID or local." },
        action: { type: "string", minLength: 1, maxLength: 128, description: "Exact event action such as entry.publish." },
        from_ms: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Inclusive UTC Unix milliseconds." },
        to_ms: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER, description: "Inclusive UTC Unix milliseconds." },
        limit: { type: "integer", minimum: 1, maximum: 100 },
        cursor: { type: "string", minLength: 1, maxLength: 512 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_entry_discussions",
    description: "List revision discussions with view_draft. Skip comment_offset newest comments per thread and return up to ten in conversation order.",
    operationId: "listEntryDiscussions",
    method: "GET",
    path: "/v1/manage/entries/{id}/discussions",
    auth: "manage",
    pathParams: ["id"],
    queryParams: ["status", "limit", "offset", "comment_offset"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: {
        id: ENTRY_ID, ...PAGE_INPUT.properties, status: { type: "string", enum: ["open", "resolved"] },
        comment_offset: { type: "integer", minimum: 0 },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_open_entry_discussion",
    description: "Open a private discussion with view_draft on a revision, optionally targeting a Part or field.",
    operationId: "openEntryDiscussion",
    method: "POST",
    path: "/v1/manage/entries/{id}/discussions",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id", "revision_id", "body"], additionalProperties: false,
      properties: {
        id: ENTRY_ID, revision_id: REVISION_ID, body: DISCUSSION_BODY,
        part_id: { type: "string", minLength: 1, maxLength: 64 },
        field_path: { type: "string", minLength: 1, maxLength: 1024, description: "Exact visible diff path such as /parts/h/value/text with part_id h." },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_reply_to_entry_discussion",
    description: "Append plain text to an open discussion with view_draft. Increments the thread version.",
    operationId: "replyToEntryDiscussion",
    method: "POST",
    path: "/v1/manage/entries/{id}/discussions/{thread_id}/replies",
    auth: "manage",
    pathParams: ["id", "thread_id"],
    inputSchema: {
      type: "object", required: ["id", "thread_id", "body"], additionalProperties: false,
      properties: { id: ENTRY_ID, thread_id: THREAD_ID, body: DISCUSSION_BODY },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_resolve_entry_discussion",
    description: "Resolve an open discussion as creator or scoped reviewer or admin with view_draft.",
    operationId: "resolveEntryDiscussion",
    method: "POST",
    path: "/v1/manage/entries/{id}/discussions/{thread_id}/resolve",
    auth: "manage",
    pathParams: ["id", "thread_id"],
    inputSchema: DISCUSSION_GUARD,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_reopen_entry_discussion",
    description: "Reopen a resolved discussion as creator or scoped reviewer or admin with view_draft.",
    operationId: "reopenEntryDiscussion",
    method: "POST",
    path: "/v1/manage/entries/{id}/discussions/{thread_id}/reopen",
    auth: "manage",
    pathParams: ["id", "thread_id"],
    inputSchema: DISCUSSION_GUARD,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_entry_schedules",
    description: "List schedule history in run order with view_draft.",
    operationId: "listEntrySchedules",
    method: "GET",
    path: "/v1/manage/entries/{id}/schedules",
    auth: "manage",
    pathParams: ["id"],
    queryParams: ["limit", "offset"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: { id: ENTRY_ID, ...PAGE_INPUT.properties },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_create_entry_schedules",
    description: "Schedule publication, expiry or both with view_draft and publish. Provide at least one UTC time. Expiry must follow publication.",
    operationId: "createEntrySchedules",
    method: "POST",
    path: "/v1/manage/entries/{id}/schedules",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id", "expected_version"], additionalProperties: false,
      properties: {
        id: ENTRY_ID,
        expected_version: { type: "integer", minimum: 1, description: "Current Entry version." },
        publish_at_ms: SCHEDULE_TIME,
        expire_at_ms: SCHEDULE_TIME,
      },
    },
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_cancel_entry_schedule",
    description: "Cancel one pending schedule with view_draft and publish. Terminal rows stay unchanged.",
    operationId: "cancelEntrySchedule",
    method: "DELETE",
    path: "/v1/manage/entries/{id}/schedules/{schedule_id}",
    auth: "manage",
    requestKind: "query",
    pathParams: ["id", "schedule_id"],
    inputSchema: {
      type: "object", required: ["id", "schedule_id"], additionalProperties: false,
      properties: { id: ENTRY_ID, schedule_id: { type: "string", minLength: 1, maxLength: 128 } },
    },
    annotations: { ...MUTATING_POLICY_ANNOTATIONS, idempotentHint: true },
  },
  {
    name: "sanguine_list_preview_destinations",
    description: "List active preview audiences and exact POST handoff URLs in the current Space. Requires view_draft and preview on the Entry.",
    operationId: "listPreviewDestinations",
    method: "GET",
    path: "/v1/manage/entries/{id}/preview-destinations",
    auth: "manage",
    pathParams: ["id"],
    inputSchema: {
      type: "object", required: ["id"], additionalProperties: false,
      properties: { id: ENTRY_ID },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_issue_preview_grant",
    description: "Issue a short-lived one-time preview grant for either a saved Entry revision (revision_id) or an unsaved candidate edit (candidate) without creating a revision. Saved previews require view_draft + preview; candidate previews require edit_own/edit_any + preview, matching base_revision_id/expected_version, full schema/field-write validation, and a 262144-byte cap. TTL is capped at 300 seconds.",
    operationId: "issuePreviewGrant",
    method: "POST",
    path: "/v1/manage/entries/{id}/previews",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: {
      type: "object",
      required: ["id", "audience"],
      additionalProperties: false,
      oneOf: [
        { required: ["revision_id"] },
        { required: ["candidate"] },
      ],
      properties: {
        id: ENTRY_ID,
        revision_id: { type: "string", minLength: 1, maxLength: 128, description: "Saved revision ID belonging to the Entry (mutually exclusive with candidate)." },
        candidate: {
          type: "object",
          required: ["base_revision_id", "expected_version", "title", "content"],
          additionalProperties: false,
          description: "Unsaved candidate draft payload to preview without creating a revision (mutually exclusive with revision_id).",
          properties: {
            base_revision_id: { type: "string", minLength: 1, maxLength: 128, description: "Current draft_revision_id that this unsaved candidate is based on." },
            expected_version: { type: "integer", minimum: 1, description: "Current Entry version matching the draft head." },
            title: { type: "string", minLength: 1, maxLength: 256, description: "Unsaved candidate Entry title." },
            slug: { type: "string", maxLength: 128, description: "Optional unsaved candidate slug (defaults to the Entry's current slug)." },
            content: { type: "object", description: "Unsaved candidate content JSON object validated against the Entry's schema and field-write permissions." },
          },
        },
        audience: { type: "string", minLength: 1, maxLength: 128, description: "Configured external frontend preview audience identifier." },
        ttl_seconds: { type: "integer", minimum: 1, maximum: 300, description: "Grant lifetime in seconds (1 to 300, default 300)." },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_revoke_preview_grant",
    description: "Idempotently revoke a Space- and Entry-scoped preview grant and atomically delete any bound unsaved preview snapshot. Requires scoped preview or admin authority on the Entry.",
    operationId: "revokePreviewGrant",
    method: "DELETE",
    path: "/v1/manage/entries/{id}/previews/{grant_id}",
    auth: "manage",
    requestKind: "query",
    pathParams: ["id", "grant_id"],
    inputSchema: {
      type: "object",
      required: ["id", "grant_id"],
      additionalProperties: false,
      properties: {
        id: ENTRY_ID,
        grant_id: { type: "string", minLength: 1, maxLength: 128, description: "Preview grant ID to revoke." },
      },
    },
    annotations: { ...MUTATING_POLICY_ANNOTATIONS, idempotentHint: true },
  },
  {
    name: "sanguine_exchange_preview_grant",
    description: "Atomically consume a single-use preview grant using SANGUINE_PREVIEW_TOKEN (preview service scope) and return the pinned draft in its locale or a visible publication for other locales in the shared delivery JSON shape with optional public-only reference expansion (0..3).",
    operationId: "exchangePreviewGrant",
    method: "POST",
    path: "/v1/preview/exchange",
    auth: "preview",
    queryParams: ["locale", "fallback"],
    requestKind: "json",
    inputSchema: {
      type: "object",
      required: ["secret"],
      additionalProperties: false,
      properties: {
        ...LOCALE_QUERY,
        secret: { type: "string", minLength: 1, maxLength: 256, description: "Opaque one-time preview grant secret." },
        expand: { type: "integer", minimum: 0, maximum: 3, description: "Optional public-only reference expansion depth (0 to 3, default 0)." },
      },
    },
    annotations: MUTATING_NON_DESTRUCTIVE_ANNOTATIONS,
  },
  {
    name: "sanguine_publish_entry",
    description: "Publish the current draft_revision_id at the current Entry version. Requires any assigned review to be complete. A matching live head is unchanged.",
    operationId: "publishEntry",
    method: "POST",
    path: "/v1/manage/entries/{id}/publish",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: PUBLICATION_INPUT,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_withdraw_entry",
    description: "Withdraw the current published_revision_id while preserving any newer draft.",
    operationId: "withdrawEntry",
    method: "POST",
    path: "/v1/manage/entries/{id}/withdraw",
    auth: "manage",
    requestKind: "json",
    pathParams: ["id"],
    inputSchema: PUBLICATION_INPUT,
    annotations: MUTATING_POLICY_ANNOTATIONS,
  },
  {
    name: "sanguine_list_schemas",
    description: "List content types and schema versions available to the caller in their Space, filtered to permitted fields and annotated with editable and public flags.",
    operationId: "listSchemas",
    method: "GET",
    path: "/v1/manage/schemas",
    auth: "manage",
    requestKind: "query",
    queryParams: ["entry_id"],
    inputSchema: {
      type: "object",
      required: [],
      additionalProperties: false,
      properties: {
        entry_id: {
          type: "string",
          minLength: 1,
          description: "Optional Entry ID within the authenticated Space to evaluate exact Entry-scoped field permissions.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
  {
    name: "sanguine_get_schema",
    description: "Fetch the caller's permitted schema description for one content type and optional schema version.",
    operationId: "getSchema",
    method: "GET",
    path: "/v1/manage/schemas/{type_key}",
    auth: "manage",
    requestKind: "query",
    pathParams: ["type_key"],
    queryParams: ["version", "entry_id"],
    inputSchema: {
      type: "object",
      required: ["type_key"],
      additionalProperties: false,
      properties: {
        type_key: {
          type: "string",
          minLength: 1,
          maxLength: 64,
          description: "Registered content type key (for example: article, page, layout_page).",
        },
        version: {
          type: "integer",
          minimum: 1,
          description: "Optional registered schema version (defaults to the latest version).",
        },
        entry_id: {
          type: "string",
          minLength: 1,
          description: "Optional Entry ID within the authenticated Space to evaluate exact Entry-scoped field permissions.",
        },
      },
    },
    annotations: READ_ONLY_ANNOTATIONS,
  },
];

export const RESOURCES: readonly ResourceDefinition[] = [
  {
    uri: "sanguine://openapi",
    name: "Sanguine OpenAPI Contract",
    description: "The Sanguine HTTP API OpenAPI 3.1.0 specification.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://health",
    name: "Sanguine Health",
    description: "Live liveness response from GET /v1/health.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://me",
    name: "Current Identity",
    description: "Authenticated principal and Space metadata from GET /v1/manage/me.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://spaces",
    name: "Accessible Spaces",
    description: "Space IDs bound to the configured manage credential from GET /v1/manage/spaces.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://locales", name: "Space locales",
    description: "Locale configuration and current version for administrators.", mimeType: "application/json",
  },
  {
    uri: "sanguine://folders",
    name: "Authorized Media Folders",
    description: "Authorized media folders from GET /v1/manage/folders.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://entries",
    name: "Authorized Root Entries",
    description: "Authorized Space-root children with current versions, draft and published revision IDs and published paths.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://schemas",
    name: "Permitted Content Schemas",
    description: "Caller-filtered content type schemas from GET /v1/manage/schemas.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://review-policies",
    name: "Review policies",
    description: "Current policies and assignments for the Space administrator.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://editorial-actions",
    name: "Editorial actions",
    description: "Actions held somewhere in this Space, subject to target checks.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://reviews",
    name: "Pending reviews",
    description: "First page of pending reviews assigned to this reviewer.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://delivery/entries",
    name: "Published Entries",
    description: "First page of visible published Entries in the delivery Space.",
    mimeType: "application/json",
  },
  {
    uri: "sanguine://audit",
    name: "Audit history",
    description: "First page of audit events within current grants.",
    mimeType: "application/json",
  },
];

export const ENTRY_TEMPLATES = [
  { uriTemplate: "sanguine://assets/{id}/usage{?scope,limit,offset}", name: "Asset usage", mimeType: "application/json" },
  { uriTemplate: "sanguine://delivery/assets/{id}", name: "Published asset" },
  { uriTemplate: "sanguine://delivery/assets/{id}/variants/{preset}", name: "Published image variant" },
  { uriTemplate: "sanguine://delivery/entries{?type,parent_id,expand,limit,cursor,locale,fallback}", name: "Browse published Entries", mimeType: "application/json" },
  { uriTemplate: "sanguine://delivery/resolve{?path,expand,locale,fallback}", name: "Resolve published path", mimeType: "application/json" },
  { uriTemplate: "sanguine://delivery/search{?q,type,limit,cursor,locale,fallback}", name: "Search published Entries", mimeType: "application/json" },
  { uriTemplate: "sanguine://delivery/entries/{id}{?expand,locale,fallback}", name: "Published Entry", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/reviews", name: "Draft review status", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/discussions", name: "Entry discussions", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/schedules", name: "Entry schedules", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/lease", name: "Entry edit lease", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/translations", name: "Entry translations", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/preview-destinations", name: "Preview destinations", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/revisions", name: "Entry revision history", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/revisions/{rev_id}", name: "Entry revision detail", mimeType: "application/json" },
  { uriTemplate: "sanguine://entries/{id}/revisions/diff{?from,to}", name: "Entry revision comparison", mimeType: "application/json" },
];
