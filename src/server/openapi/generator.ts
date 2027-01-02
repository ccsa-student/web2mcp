import { effectOf } from '../../shared/requests.js';
import { addedPrices } from '../../shared/prices.js';
import { liveTools } from '../../shared/siteTree.js';
import type { FieldRecipe, SiteBlueprint, ToolParam, ToolSpec, ValueType } from '../../shared/types.js';

export interface OpenApiDocument {
  openapi: '3.1.0';
  info: {
    title: string;
    version: string;
    description: string;
  };
  servers: Array<{ url: string; description?: string }>;
  paths: Record<string, Record<string, unknown>>;
  components: {
    schemas: Record<string, unknown>;
  };
}

function valueTypeToJsonSchema(valueType: ValueType): Record<string, unknown> {
  switch (valueType) {
    case 'number':
    case 'price':
      return { type: ['number', 'string'] };
    case 'boolean':
      return { type: ['boolean', 'string'] };
    case 'url':
    case 'image':
      return { type: 'string', format: 'uri' };
    case 'email':
      return { type: 'string', format: 'email' };
    case 'date':
      return { type: 'string', format: 'date-time' };
    case 'currency':
    case 'text':
    default:
      return { type: 'string' };
  }
}

function fieldRecipeToSchema(field: FieldRecipe): Record<string, unknown> {
  const base = valueTypeToJsonSchema(field.valueType);
  const schema = field.multiple
    ? {
        type: 'array',
        items: base,
      }
    : base;

  return {
    ...schema,
    description: field.description || `Extracted field "${field.name}" (${field.valueType})`,
    'x-web2mcp-strategy': field.strategy,
    'x-web2mcp-selector': field.selector,
  };
}

function toolParamToSchema(param: ToolParam): Record<string, unknown> {
  const schema: Record<string, unknown> = {
    type: param.type,
    description: param.description,
  };
  if (param.defaultValue !== undefined) {
    schema.default = param.defaultValue;
  }
  if (param.in) {
    schema['x-web2mcp-in'] = param.in;
  }
  if (param.queryParamName) {
    schema['x-web2mcp-query-param'] = param.queryParamName;
  }
  return schema;
}

function sanitizeSchemaName(input: string): string {
  return input
    .replace(/[^a-zA-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
}

function buildToolItemSchema(tool: ToolSpec): Record<string, unknown> {
  const properties: Record<string, unknown> = {};
  const required: string[] = [];

  for (const field of tool.fields) {
    properties[field.name] = fieldRecipeToSchema(field);
    if (field.required) {
      required.push(field.name);
    }
  }

  for (const { field, amount, currency } of addedPrices(tool.fields)) {
    if (amount) properties[amount] = { type: 'number', description: `The amount in "${field.name}". Left out when it is not certain.` };
    if (currency) properties[currency] = { type: 'string', description: `The currency code of "${field.name}", such as EUR. Left out when it is not certain.` };
  }

  const schema: Record<string, unknown> = {
    type: 'object',
    properties,
  };
  if (required.length > 0) {
    schema.required = required;
  }
  return schema;
}

export function generateOpenApiSpec(
  blueprint: SiteBlueprint,
  baseUrl = 'http://127.0.0.1:4321',
): OpenApiDocument {
  const tools = liveTools(blueprint);
  const asksFirst = tools.some((tool) => effectOf(tool) === 'changes');
  const cleanBase = baseUrl.replace(/\/+$/, '');
  const paths: Record<string, Record<string, unknown>> = {};
  const schemas: Record<string, unknown> = {
    ValidationResult: {
      type: 'object',
      properties: {
        valid: { type: 'boolean' },
        failureKind: {
          type: 'string',
          enum: [
            'none',
            'transient_http',
            'empty_page',
            'empty_collection',
            'missing_required_fields',
            'type_mismatch',
          ],
        },
        itemCount: { type: 'integer', minimum: 0 },
        requiredCoverage: { type: 'number', minimum: 0, maximum: 1 },
        typeAccuracy: { type: 'number', minimum: 0, maximum: 1 },
        issues: { type: 'array', items: { type: 'string' } },
      },
      required: ['valid', 'failureKind', 'itemCount', 'requiredCoverage', 'typeAccuracy', 'issues'],
    },
    HealEvent: {
      type: 'object',
      properties: {
        id: { type: 'string' },
        siteId: { type: 'string' },
        toolName: { type: 'string' },
        timestamp: { type: 'string', format: 'date-time' },
        status: {
          type: 'string',
          enum: ['healed', 'failed', 'transient_error', 'rolled_back', 'pending', 'rejected'],
        },
        winningTier: { type: 'integer', enum: [1, 2, 3] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        fromVersion: { type: 'integer' },
        toVersion: { type: 'integer' },
        triggerReason: { type: 'string' },
        diffs: { type: 'array', items: { type: 'object' } },
        canaryPassed: { type: 'boolean' },
        canaryNotes: { type: 'array', items: { type: 'string' } },
        beforeSamples: { type: 'array', items: { type: 'object' } },
        afterSamples: { type: 'array', items: { type: 'object' } },
        resolvedAt: { type: 'string', format: 'date-time' },
        durationMs: { type: 'number' },
      },
    },
    ExecutionEnvelope: {
      type: 'object',
      properties: {
        ok: { type: 'boolean' },
        siteId: { type: 'string' },
        toolName: { type: 'string' },
        url: { type: 'string', format: 'uri' },
        statusCode: { type: 'integer' },
        blueprintVersion: { type: 'integer' },
        sourceMode: { type: 'string', enum: ['html', 'json_api'] },
        fallbackUsed: { type: 'boolean' },
        fallbackFromTool: { type: 'string' },
        data: {},
        itemCount: { type: 'integer' },
        pagesFetched: { type: 'integer', minimum: 1, description: 'How many pages were read.' },
        capturedApis: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              url: { type: 'string', format: 'uri' },
              method: { type: 'string' },
              statusCode: { type: 'integer' },
              contentType: { type: 'string' },
              itemCountHint: { type: 'integer' },
              sampleKeys: { type: 'array', items: { type: 'string' } },
              isGraphql: { type: 'boolean' },
              graphqlOperationName: { type: 'string' },
            },
          },
        },
        healed: { type: 'boolean' },
        cached: { type: 'boolean' },
        cacheAgeMs: { type: 'number', minimum: 0 },
        hasMorePages: { type: 'boolean', description: 'Whether the site has pages after the ones read, as far as its links and answers show. Missing when they do not.' },
        stoppedEarly: {
          type: 'string',
          enum: ['limit', 'failed', 'login', 'maintenance', 'repeated'],
          description:
            'Why reading stopped before the end of the list or the number of pages asked for. limit: one run reads no more pages. failed: a later page could not be found or read. login or maintenance: the site showed that in place of a later page. repeated: a later page held only items already read.',
        },
        filteredFromList: { type: 'boolean', description: 'The search gave nothing usable, so the first page of the list was filtered.' },
        emptyList: { type: 'boolean', description: 'The search found nothing, and no item could be read from the full list.' },
        uncheckedList: { type: 'boolean', description: 'The search found nothing, and the full list could not be read.' },
        unreadPage: { type: 'boolean', description: 'No item came out, and none could be read from the answer.' },
        trust: {
          type: 'object',
          description: 'How fresh and how certain the answer is. Given for tools that read.',
          properties: {
            readAt: {
              type: 'string',
              description:
                'When the data was read from the site, or when the run was tried if ok is false. For an archived copy, the date of the copy.',
            },
            fromCache: { type: 'boolean', description: 'The data was kept from an earlier run.' },
            certainty: {
              type: 'string',
              enum: ['high', 'medium', 'low'],
              description:
                'high: nothing looked odd. medium: usable, but read the reasons. low: the run failed or values may be wrong.',
            },
            reasons: { type: 'array', items: { type: 'string' }, description: 'Why, in plain words.' },
          },
          required: ['readAt', 'fromCache', 'certainty', 'reasons'],
        },
        pendingHealEventId: { type: 'string' },
        healEvent: { $ref: '#/components/schemas/HealEvent' },
        pendingHealEvent: { $ref: '#/components/schemas/HealEvent' },
        validation: { $ref: '#/components/schemas/ValidationResult' },
        warning: { type: 'string' },
        error: { type: 'string' },
        errorKind: {
          type: 'string',
          enum: [
            'transient_http',
            'dom_drift',
            'validation_failed',
            'invalid_input',
            'not_found',
            'auth_expired',
          ],
        },
        durationMs: { type: 'number' },
        executedAt: { type: 'string', format: 'date-time' },
      },
      required: [
        'ok',
        'siteId',
        'toolName',
        'url',
        'blueprintVersion',
        'data',
        'itemCount',
        'healed',
        'validation',
        'durationMs',
        'executedAt',
      ],
    },
  };
  if (asksFirst) {
    schemas.RequestAnswer = {
      type: 'object',
      properties: {
        request: {
          type: 'object',
          properties: {
            id: { type: 'string' },
            state: {
              type: 'string',
              enum: ['waiting', 'sending', 'accepted', 'unclear', 'not_sent', 'declined', 'expired'],
            },
          },
          required: ['id', 'state'],
        },
        message: { type: 'string' },
        statusUrl: { type: 'string', format: 'uri-reference' },
      },
      required: ['request', 'message', 'statusUrl'],
    };
  }

  for (const tool of tools) {
    const schemaName = `${sanitizeSchemaName(tool.name)}Item`;
    const isListLike = tool.kind === 'collection' || tool.kind === 'search' || tool.kind === 'action';
    const itemSchema = buildToolItemSchema(tool);
    schemas[schemaName] = itemSchema;

    const dataSchema = isListLike
      ? { type: 'array', items: { $ref: `#/components/schemas/${schemaName}` } }
      : { $ref: `#/components/schemas/${schemaName}` };

    const responseSchemaName = `${sanitizeSchemaName(tool.name)}Response`;
    schemas[responseSchemaName] = {
      allOf: [
        { $ref: '#/components/schemas/ExecutionEnvelope' },
        {
          type: 'object',
          properties: {
            data: dataSchema,
          },
        },
      ],
    };

    const bodyProperties: Record<string, unknown> = {};
    const bodyRequired: string[] = [];
    for (const param of tool.params) {
      bodyProperties[param.name] = toolParamToSchema(param);
      if (param.required) {
        bodyRequired.push(param.name);
      }
    }

    const requestBodySchema: Record<string, unknown> = {
      type: 'object',
      properties: bodyProperties,
    };
    if (bodyRequired.length > 0) {
      requestBodySchema.required = bodyRequired;
    }

    const routePath = `/api/v1/${encodeURIComponent(blueprint.slug)}/${encodeURIComponent(tool.name)}`;
    const effect = effectOf(tool);
    const outcomes =
      effect === 'changes'
        ? {
            '202': {
              description:
                'Nothing is sent until the user says yes in web2mcp. GET statusUrl until the state is no longer waiting or sending.',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/RequestAnswer' },
                },
              },
            },
          }
        : {
            '200': {
              description: `Tool execution result for ${tool.name}`,
              content: {
                'application/json': {
                  schema: { $ref: `#/components/schemas/${responseSchemaName}` },
                },
              },
            },
            '502': {
              description: 'Upstream execution failed or DOM drift could not be healed',
              content: {
                'application/json': {
                  schema: { $ref: '#/components/schemas/ExecutionEnvelope' },
                },
              },
            },
          };
    const responses = {
      ...outcomes,
      '404': {
        description: 'Site, tool or item not found',
      },
      '405': {
        description: 'Method not allowed; use POST with application/json',
      },
      '415': {
        description: 'Unsupported media type; use application/json',
      },
    };

    const modeDetails: string[] = [];
    if (tool.sourceMode) {
      modeDetails.push(`Source mode: ${tool.sourceMode}`);
    }
    if (tool.method === 'POST') {
      modeDetails.push(`Upstream method: POST`);
    }
    if (tool.isGraphql) {
      modeDetails.push('GraphQL operation');
    }
    if (tool.kind === 'action') {
      modeDetails.push(`Interactive action (${tool.actionSteps?.length ?? 0} step(s))`);
    }
    const modeSuffix = modeDetails.length > 0 ? ` ${modeDetails.join(' · ')}.` : '';

    const hasBodyOrVariableParams = tool.params.some(
      (p) => p.in === 'body' || p.in === 'variable',
    );
    const paramHint = hasBodyOrVariableParams
      ? ' Pass structured body/variable parameters in the JSON object.'
      : '';

    paths[routePath] = {
      post: {
        operationId: `${sanitizeSchemaName(tool.name)}_post`,
        summary: tool.description || `Execute ${tool.name}`,
        description: `Invoke self-healing tool "${tool.name}" on ${blueprint.name} using a JSON body.${modeSuffix}${paramHint}`,
        tags: [blueprint.slug],
        'x-web2mcp-kind': tool.kind,
        ...(asksFirst ? { 'x-web2mcp-effect': effect } : {}),
        'x-web2mcp-method': tool.method,
        'x-web2mcp-source-mode': tool.sourceMode ?? 'html',
        ...(tool.isGraphql ? { 'x-web2mcp-graphql': true } : {}),
        ...(tool.requestBodyTemplate ? { 'x-web2mcp-request-body-template': tool.requestBodyTemplate } : {}),
        ...(tool.actionSteps && tool.actionSteps.length > 0
          ? { 'x-web2mcp-action-steps': tool.actionSteps }
          : {}),
        ...(tool.jsonPagination ? { 'x-web2mcp-json-pagination': tool.jsonPagination } : {}),
        requestBody: {
          required: bodyRequired.length > 0,
          content: {
            'application/json': {
              schema: requestBodySchema,
            },
          },
        },
        responses,
      },
    };
  }

  return {
    openapi: '3.1.0',
    info: {
      title: `${blueprint.name} — web2mcp API`,
      version: `${blueprint.version}.0.0`,
      description:
        blueprint.description ||
        `Self-healing REST API generated by web2mcp from ${blueprint.url} (blueprint v${blueprint.version}).`,
    },
    servers: [{ url: cleanBase, description: 'web2mcp server' }],
    paths,
    components: { schemas },
  };
}
