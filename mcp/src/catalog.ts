export type JsonSchemaType = "object" | "string" | "integer" | "boolean";

export interface JsonSchema {
  readonly type: JsonSchemaType;
  readonly description?: string;
  readonly enum?: readonly string[];
  readonly minLength?: number;
  readonly maxLength?: number;
  readonly minimum?: number;
  readonly maximum?: number;
  readonly required?: readonly string[];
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
export type AuthRequirement = "none" | "manage" | "delivery";

export interface ToolDefinition {
  readonly name: string;
  readonly description: string;
  readonly operationId: string;
  readonly method: HttpMethod;
  readonly path: string;
  readonly auth: AuthRequirement;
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

const MUTATING_POLICY_ANNOTATIONS: ToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  idempotentHint: false,
  openWorldHint: false,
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
];
