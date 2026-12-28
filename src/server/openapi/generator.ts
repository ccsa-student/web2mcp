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
        status: { type: 'string', enum: ['healed', 'failed', 'transient_error'] },
        winningTier: { type: 'integer', enum: [1, 2, 3] },
        confidence: { type: 'number', minimum: 0, maximum: 1 },
        fromVersion: { type: 'integer' },
        toVersion: { type: 'integer' },
        triggerReason: { type: 'string' },
        diffs: { type: 'array', items: { type: 'object' } },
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
        data: {},
        itemCount: { type: 'integer' },
        pagesFetched: { type: 'integer', minimum: 1 },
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
            },
          },
        },
        healed: { type: 'boolean' },
        healEvent: { $ref: '#/components/schemas/HealEvent' },
        validation: { $ref: '#/components/schemas/ValidationResult' },
        error: { type: 'string' },
        errorKind: { type: 'string' },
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

  for (const tool of blueprint.tools) {
    const schemaName = `${sanitizeSchemaName(tool.name)}Item`;
    const isListLike = tool.kind === 'collection' || tool.kind === 'search';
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

    const queryParams = tool.params.map((p) => ({
      name: p.name,
      in: 'query',
      required: p.required,
      description: p.description,
      schema: toolParamToSchema(p),
    }));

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
    const responses = {
      '200': {
        description: `Tool execution result for ${tool.name}`,
        content: {
          'application/json': {
            schema: { $ref: `#/components/schemas/${responseSchemaName}` },
          },
        },
      },
      '404': {
        description: 'Site or tool not found',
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

    paths[routePath] = {
      get: {
        operationId: `${sanitizeSchemaName(tool.name)}_get`,
        summary: tool.description || `Execute ${tool.name}`,
        description: `Invoke self-healing tool "${tool.name}" on ${blueprint.name} using query parameters.${tool.sourceMode ? ` Source mode: ${tool.sourceMode}.` : ''}`,
        tags: [blueprint.slug],
        'x-web2mcp-source-mode': tool.sourceMode ?? 'html',
        parameters: queryParams,
        responses,
      },
      post: {
        operationId: `${sanitizeSchemaName(tool.name)}_post`,
        summary: tool.description || `Execute ${tool.name}`,
        description: `Invoke self-healing tool "${tool.name}" on ${blueprint.name} using a JSON body.${tool.sourceMode ? ` Source mode: ${tool.sourceMode}.` : ''}`,
        tags: [blueprint.slug],
        'x-web2mcp-source-mode': tool.sourceMode ?? 'html',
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
