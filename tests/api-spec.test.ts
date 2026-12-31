import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { createApp, type Web2McpApp } from '../src/server/app.js';
import { promoteCapturedApiToTool } from '../src/server/discovery/apiPromoter.js';
import { isWriteLike } from '../src/server/discovery/apiPatterns.js';
import { parseApiSpec } from '../src/server/discovery/apiSpec.js';
import { discoverSite } from '../src/server/discovery/discoverSite.js';
import { addPublished, readPublished } from '../src/server/discovery/publishedSources.js';
import { buildPortableExportBundle } from '../src/server/export/portableExporter.js';
import { applyClientFilters } from '../src/server/healing/contractValidator.js';
import { executeTool } from '../src/server/healing/healingEngine.js';
import { mergeCapturedApis } from '../src/server/healing/paginationRunner.js';
import { buildToolRequestUrl } from '../src/server/healing/toolUrlBuilder.js';
import { createBlueprintStore, type BlueprintStore } from '../src/server/store/blueprintStore.js';
import { siteBlueprintSchema } from '../src/shared/schemas.js';
import type { SiteBlueprint, ToolSpec } from '../src/shared/types.js';
import { startCyclicSite, type CyclicSite } from './helpers/cyclicSite.js';

const ORIGIN = 'https://x.test';
const SPEC_URL = `${ORIGIN}/openapi.json`;
const json = (schema: unknown = { type: 'array', items: { type: 'object' } }) => ({
  responses: { 200: { description: 'OK', content: { 'application/json': { schema } } } },
});
const spec = (paths: unknown, rest: object = {}) => ({ openapi: '3.0.3', paths, ...rest });
const parse = (doc: unknown) => parseApiSpec(doc, SPEC_URL, ORIGIN)!;
const urlsOf = (doc: unknown) => parse(doc).apis.map(({ url }) => url);

describe('reading an API spec', () => {
  it('tells a spec from a page', () => {
    for (const other of ['<html></html>', {}, { openapi: '3.0.0' }, [], null, { swagger: '1.2', paths: {} }]) {
      expect(parseApiSpec(other, SPEC_URL, ORIGIN)).toBeUndefined();
    }
    for (const version of [{ openapi: '3.0.0' }, { openapi: '3.1.0' }, { swagger: '2.0' }]) {
      expect(parseApiSpec({ ...version, paths: {} }, SPEC_URL, ORIGIN)).toEqual({ apis: [], unused: 0 });
    }
  });

  it('reads operations the spec way', () => {
    const expected = {
      url: `${ORIGIN}/v1/pets/{pet_id}`,
      method: 'GET',
      statusCode: 0,
      contentType: 'application/json',
      source: 'published',
      description: 'One pet',
      itemsJsonPath: '$',
      queryParams: ['status'],
      params: [
        { name: 'pet_id', type: 'number', description: 'Its number', required: true, defaultValue: 7, in: 'path' },
        {
          name: 'status',
          type: 'string',
          description: 'API parameter "status". One of: sold, free',
          required: false,
          in: 'query',
          queryParamName: 'status',
        },
      ],
    };
    const pet = { type: 'object', properties: { name: { type: 'string' } } };
    const modern = spec(
      {
        '/pets/{petId}': {
          parameters: [{ $ref: '#/components/parameters/Id' }],
          get: {
            summary: ' One\n pet ',
            parameters: [{ $ref: '#/components/parameters/Status' }],
            ...json({ $ref: '#/components/schemas/Pet' }),
          },
        },
      },
      {
        servers: [{ url: '/v1/' }],
        components: {
          schemas: { Pet: pet },
          parameters: {
            Id: {
              name: 'petId',
              in: 'path',
              required: true,
              description: 'Its number',
              schema: { type: 'integer', example: 7 },
            },
            Status: { name: 'status', in: 'query', schema: { type: 'string', enum: ['sold', 'free'] } },
          },
        },
      },
    );
    const swagger = {
      swagger: '2.0',
      host: 'x.test',
      basePath: '/v1',
      schemes: ['http', 'https'],
      produces: ['application/json'],
      definitions: { Pet: pet },
      parameters: {
        Id: { name: 'petId', in: 'path', required: true, description: 'Its number', type: 'integer', 'x-example': 7 },
      },
      paths: {
        '/pets/{petId}': {
          get: {
            summary: 'One pet',
            parameters: [
              { $ref: '#/parameters/Id' },
              { name: 'status', in: 'query', type: 'string', enum: ['sold', 'free'] },
            ],
            responses: { 200: { schema: { $ref: '#/definitions/Pet' } } },
          },
        },
      },
    };
    expect(parse(modern)).toEqual({ apis: [expected], unused: 0 });
    expect(parse(swagger)).toEqual({ apis: [expected], unused: 0 });
  });

  it('uses only safe reads', () => {
    const doc = spec({
      '/pets': { get: json(), post: json(), delete: json() },
      '/old': { get: { ...json(), deprecated: true } },
      '/user/logout': { get: json() },
      '/keyed': { get: { ...json(), parameters: [{ name: 'X-Key', in: 'header', required: true }] } },
      '/photo': { get: { responses: { 200: { content: { 'image/png': {} } } } } },
    });
    expect(parse(doc)).toMatchObject({ apis: [{ url: `${ORIGIN}/pets` }], unused: 6 });
  });

  it('loses only the operation it cannot read', () => {
    const example = (value: string) => [{ name: 'id', in: 'path', required: true, schema: { type: 'string' }, example: value }];
    const doc = spec({
      '/a/../b': { get: json() },
      '/c/{id}': { get: { ...json(), parameters: example('..') } },
      '/d/{id}': { get: { ...json(), parameters: example('\ud800') } },
      '/fine': { get: json() },
    });
    expect(parse(doc)).toMatchObject({ apis: [{ url: `${ORIGIN}/fine` }], unused: 3 });
  });

  describe('tells reading from changing', () => {
    const list = (words: string) => words.split(' ');
    const changing = list(
      '/api/cart/add /api/deleteItem/3 /api/deletePet /api/resetPassword /api/purge /api/DELETE_all /api/HTTPDelete ' +
        '/%64elete /%ff-delete /userDelete /user-delete /bulkDelete /_delete /delete2 /jobs/1:cancel /jobs/{id}:delete ' +
        '/api/items/{id}/archive /deactivate/4 /activate/4 /drop/4 /kill /shutdown /reboot /rotateKeys ' +
        '/regenerate-token /transfer /confirm/order /ban/4 /emptyTrash /logoutAll /api/item?action=delete ' +
        '/api/run?cmd=clear-cache /a?purge=true /a?reset=1 /a?action=item.delete /a?actions=purge /a?_action=purge ' +
        '/a?mode=delete /a?query=mutation%20{%20deleteAll%20} /a?q=mutation{deleteAll} /data-set /jobRun ' +
        '/workflows/{id}/run /getAndDelete /getAndSet /mark-as-read /setView /get/run /list-runs/delete ' +
        '/deleteuser /deleteall /removeitem /resetpassword /emptytrash /bulkdelete /userdelete /clearcache /createuser ' +
        '/updateprofile /sendmail /resend /deletedata /createdevice /findanddelete /block/4 /lock /pause /resume /close ' +
        '/reopen /move /merge /install /grant /deny /charge /reserve /release /migrate /expire /invalidate /dismiss ' +
        '/void /deposit /patch /write /overwrite /getAndLock',
    );
    const reading = list(
      '/orders /updates /posts/{id} /products /settings /addresses /transfers /cancellations /created /undeleted ' +
        '/{update_id} /users?sort=updated /items?set=2 /list?start=0&action=list /a?q=delete /a?search=how%20to%20remove ' +
        '/a?query=mutation /getRun/4 /list-import /view_archive /findTransfer ' +
        '/updates /updated /updater /created /creates /creator /deleted /removed /sender /senders /sending /cleared ' +
        '/clearing /clearance /nuclear /unclear /resets /preset /presets /emptying /createdat /updatedby /createdate ' +
        '/updatetime /blocks/4 /releases /charges /getBlock /list-release /view-patch /closed /a?sort=createdat',
    );
    const query = (name: string, rest: object = {}) => ({ name, in: 'query', required: true, schema: { type: 'string' }, ...rest });
    const using = (...parameters: object[]) => ({ parameters });
    const values = (...choices: string[]) => ({ schema: { type: 'string', enum: choices } });

    it.each([
      ...changing.map((path) => [path, true] as const),
      ...reading.map((path) => [path, false] as const),
    ])('in the address %s', (path, expected) => {
      expect(isWriteLike(ORIGIN + path)).toBe(expected);
    });

    it.each([
      ...list(
        'deleteEverything UsersController_remove users.reset user_delete users-delete UserService_DeleteUser ' +
          'adminDeleteUsers users:purge',
      ).map((operationId) => [{ operationId }, true] as const),
      ...list('getAndDelete getAndRun markAsRead setView jobRun').map((operationId) => [{ operationId }, true] as const),
      ...list('pets_list getWorkflowRun list-data-set runs.get').map((operationId) => [{ operationId }, false] as const),
      [{ summary: 'Deletes all data' }, true],
      [{ summary: 'Maintenance', description: 'Purge the cache' }, true],
      [{ summary: 'Lists all deletes' }, false],
      [using(query('purge', { example: true })), true],
      [using(query('reset', { example: '1' })), true],
      [using(query('action', { example: 'item.delete' })), true],
      [using(query('actions', { example: 'purge' })), true],
      [using(query('_action', { example: 'purge' })), true],
      [using(query('query', { example: 'mutation { deleteAll }' })), true],
      [using(query('mode', values('delete', 'show'))), true],
      [using(query('action', { required: false, ...values('list', 'delete') })), true],
      [using(query('op', { schema: { type: 'array', items: { enum: ['purge'] } } })), true],
      [using(query('action', { schema: { const: 'delete' } })), true],
      [using(query('action', { example: 'list' })), true],
      [using(query('action', values('list', 'stats'))), false],
      [using(query('task', { schema: { type: 'integer' } })), false],
      [using(query('sort', { example: 'updated' })), false],
      [using(query('set', { example: 2 })), false],
      [using(query('search', { example: 'delete' })), false],
    ] as const)('in the operation %j', (operation, expected) => {
      expect(parse(spec({ '/a': { get: { ...json(), ...operation } } }))).toMatchObject(
        expected ? { apis: [], unused: 1 } : { apis: [{ url: `${ORIGIN}/a` }], unused: 0 },
      );
    });

    it.each([
      ['/workflows/{id}/run', 'getWorkflowRun', false],
      ['/workflows/{id}/run/', 'getWorkflowRun', false],
      ['/workflows/{id}/run', 'workflowRun', true],
      ['/workflows/{id}/run', undefined, true],
      ['/workflows/{id}/delete', 'getWorkflowRun', true],
      ['/workflows/{id}/run-delete', 'getWorkflowRun', true],
      ['/run/{id}/log', 'getRunLog', true],
      ['/release/latest/block', 'getBlock', true],
      ['/chain/block', 'getBlock', false],
    ])('in the path %s of the operation %s', async (path, operationId, expected) => {
      const parameters = path.includes('{') ? [{ name: 'id', in: 'path', required: true, schema: { type: 'integer' }, example: 4 }] : [];
      const { apis } = parse(spec({ [path]: { get: { ...json(), operationId, parameters } } }));
      expect(apis).toHaveLength(expected ? 0 : 1);
    });

    it('in a summary, unless the operation is a plain read', () => {
      const unusedFor = (operationId: string, summary: string) =>
        parse(spec({ '/a': { get: { ...json(), operationId, summary } } })).unused;
      expect(unusedFor('getRelease', 'Release notes')).toBe(0);
      expect(unusedFor('getRelease', 'Deletes the release')).toBe(1);
      expect(unusedFor('release', 'Release notes')).toBe(1);
    });

    it('in a last path segment that is free', () => {
      const [id, step] = ['id', 'step'].map((name) => ({ name, in: 'path', required: true, schema: { type: 'string' }, example: 'run' }));
      const paths = { '/jobs/{id}/{step}': { get: { ...json(), operationId: 'getJob', parameters: [{ ...id, example: '4' }, step] } } };
      expect(parse(spec(paths)).unused).toBe(1);
    });

    it('in a free path value', () => {
      const parameters = [{ name: 'task', in: 'path', required: true, schema: { type: 'string' }, example: 'show' }];
      expect(parse(spec({ '/a/{task}': { get: { ...json(), parameters } } })).unused).toBe(1);
    });

    it('and leaves out optional parameters that could change data', () => {
      const optional = { required: false };
      const parameters = [
        query('action', optional),
        query('purge', optional),
        query('mode', { ...optional, ...values('show', 'delete') }),
        query('page', optional),
      ];
      expect(parse(spec({ '/a': { get: { ...json(), parameters } } }))).toMatchObject({
        apis: [{ params: [{ name: 'page' }], queryParams: ['page'] }],
        unused: 0,
      });
    });
  });

  it('accepts answers of any type and of no stated type', () => {
    const doc = spec({
      '/any': { get: { responses: { 200: { content: { '*/*': {} } } } } },
      '/unstated': { get: { responses: { 200: { description: 'OK' } } } },
      '/hal': { get: { responses: { '2XX': { content: { 'application/hal+json': {} } } } } },
    });
    expect(parse(doc)).toMatchObject({ apis: [{}, {}, {}], unused: 0 });
  });

  it('survives circular and outside references', () => {
    const doc = spec(
      {
        '/loop': { get: { ...json({ $ref: '#/components/schemas/Loop' }), parameters: [{ $ref: '#/components/loop' }] } },
        '/tree': { get: json({ $ref: '#/components/schemas/Tree' }) },
        '/outside/{id}': { get: { ...json(), parameters: [{ $ref: 'https://evil.test/params.json#/id' }] } },
      },
      {
        components: {
          loop: { $ref: '#/components/loop' },
          schemas: {
            Loop: { $ref: '#/components/schemas/Loop' },
            Tree: { type: 'object', properties: { parent: { $ref: '#/components/schemas/Tree' } } },
          },
        },
      },
    );
    expect(parse(doc)).toMatchObject({
      apis: [{ url: `${ORIGIN}/loop`, params: [] }, { url: `${ORIGIN}/tree`, itemsJsonPath: '$' }],
      unused: 1,
    });
  });

  it.each([
    [[{ url: '/v2' }], [`${ORIGIN}/v2/a`]],
    [undefined, [`${ORIGIN}/a`]],
    [[{ url: 'https://{area}.x.test/{v}', variables: { area: { default: 'eu' }, v: { default: 'v3' } } }], ['https://eu.x.test/v3/a']],
    [[{ url: 'http://x.test/api' }], [`${ORIGIN}/api/a`]],
    [[{ url: 'https://api.other.test' }], ['https://api.other.test/a']],
    [[{ url: 'https://api.other.test' }, { url: 'https://x.test/own' }], [`${ORIGIN}/own/a`]],
    [[{ url: 'http://127.0.0.1/v1' }], []],
    [[{ url: 'http://10.0.0.1/v1' }], []],
    [[{ url: 'ftp://files.test' }], []],
  ])('handles base addresses: %j', (servers, expected) => {
    expect(urlsOf(spec({ '/a': { get: json() } }, { servers }))).toEqual(expected);
  });

  it('prefers the closest base address', () => {
    const doc = spec(
      { '/a': { servers: [{ url: '/path' }], get: { ...json(), servers: [{ url: '/operation' }] } }, '/b': { get: json() } },
      { servers: [{ url: '/file' }] },
    );
    expect(urlsOf(doc)).toEqual([`${ORIGIN}/operation/a`, `${ORIGIN}/file/b`]);
  });

  it('cannot be sent to another host by a path', () => {
    expect(parse(spec({ '@evil.test/a': { get: json() }, '.evil.test/a': { get: json() } }))).toEqual({
      apis: [],
      unused: 2,
    });
  });

  it('keeps the 40 simplest', () => {
    const paths = Array.from({ length: 60 }, (_, at) =>
      at % 2
        ? [`/plain${at}`, { get: json() }]
        : [`/one${at}`, { get: { ...json(), parameters: [{ name: 'q', in: 'query', required: true, schema: {} }] } }],
    );
    const { apis, unused, apisCut } = parse(spec(Object.fromEntries(paths)));
    expect(unused).toBe(20);
    expect(apisCut).toBe(true);
    expect(parse(spec(Object.fromEntries(paths.slice(0, 40)))).apisCut).toBeUndefined();
    expect(apis).toHaveLength(40);
    expect(apis.slice(0, 30).every(({ url }) => url.includes('/plain'))).toBe(true);
  });

  describe('hostile specs', () => {
    const quickly = (doc: object) => {
      const startedAt = performance.now();
      const result = parse(doc);
      expect(performance.now() - startedAt).toBeLessThan(2_000);
      return result;
    };
    const query = (name: string, rest: object = {}) => ({ name, in: 'query', schema: { type: 'string' }, ...rest });
    const share = (count: number, item: object) =>
      Object.fromEntries(Array.from({ length: count }, (_, at) => [`/a${at}`, item]));

    it('visits a schema that contains itself once', () => {
      const own = { $ref: '#/components/schemas/A' };
      const schemas = { A: { type: 'object', allOf: Array(120).fill(own), properties: { a: own } } };
      expect(quickly(spec({ '/a': { get: json(own) } }, { components: { schemas } })).apis).toHaveLength(1);
    });

    it('cuts text before cleaning it', () => {
      const parameters = [query('q', { description: 'a '.repeat(1_000_000) })];
      const { apis, unused } = quickly(spec(share(200, { get: { ...json(), parameters } })));
      expect([apis.length, unused]).toEqual([40, 160]);
      expect(apis[0].params![0].description.length).toBeLessThanOrEqual(300);
    });

    it('stops at the time limit whatever the paths and servers hold', () => {
      const servers = Array.from({ length: 100 }, (_, at) => ({ url: `https://h${at}.example.org/a` }));
      const filled = { url: '{a}'.repeat(166), variables: { a: { default: 'x'.repeat(500) } } };
      expect(quickly(spec(share(150_000, { get: {} }), { servers })).unused).toBeGreaterThan(0);
      expect(quickly(spec(share(3_000, { get: {} }), { servers: Array(100).fill(filled) })).apis).toEqual([]);
      quickly(spec(share(20_000, { get: json(), servers: Array(100).fill(filled) })));
    });

    it('scans long lists of values once for each parameter at most', () => {
      const values = { enum: Array.from({ length: 300_000 }, (_, at) => `view${at}`) };
      const parameters = Array.from({ length: 100 }, (_, at) => query(`q${at}`, { schema: { $ref: '#/values' } }));
      quickly(spec(share(3_000, { parameters, get: { ...json(), parameters } }), { values }));
    });

    it('does not count operations it had no time for', () => {
      const parameters = Array.from({ length: 100 }, (_, at) => query(`q${at}`, { schema: { enum: Array(300).fill('view') } }));
      const { apis, unused } = quickly(spec(share(50_000, { parameters, get: json() })));
      expect(apis.length).toBeGreaterThan(0);
      expect(apis.length + unused).toBeLessThan(50_000);
    });

    it('finds the simplest operations of an ordinary large spec', () => {
      const ref = (at: number) => ({ $ref: `#/components/schemas/S${at % 800}` });
      const schemas = Object.fromEntries(
        Array.from({ length: 800 }, (_, at) => {
          const fields = Array.from({ length: 12 }, (__, field) => [
            `field${field}`,
            field < 3
              ? ref(at * 7 + field * 31 + 1)
              : field === 5
                ? { type: 'array', items: ref(at + field) }
                : { type: 'string', description: 'some text here' },
          ]);
          return [`S${at}`, { type: 'object', properties: Object.fromEntries(fields) }];
        }),
      );
      const id = { name: 'id', in: 'path', required: true, schema: { type: 'string' } };
      const paths = Array.from({ length: 2_000 }, (_, at) =>
        at < 1_950
          ? [`/things${at}/{id}`, { get: { ...json(ref(at)), parameters: [id] } }]
          : [`/simple${at}`, { get: json(ref(at)) }],
      );
      const { apis, unused } = quickly(spec(Object.fromEntries(paths), { components: { schemas } }));
      expect(apis.filter(({ url }) => url.includes('/simple'))).toHaveLength(40);
      expect(unused).toBe(1_960);
    });

    it('searches a huge answer for lists in time', () => {
      const names = Array.from({ length: 300_000 }, (_, at) => [`p${at}`, { type: 'string' }]);
      const schema = { type: 'object', properties: Object.fromEntries(names) };
      expect(quickly(spec(share(3_000, { get: json(schema) }))).apis).toHaveLength(40);
    });

    it('stores little of a large spec', () => {
      const long = 'x'.repeat(1_000_000);
      const wide = Array.from({ length: 20 }, (_, at) => query(`q${at}`, { schema: { enum: [long, ...Array(9).fill(long)] } }));
      const { apis } = quickly(spec(share(40, { get: { ...json(), summary: long, parameters: wide } })));
      expect(apis).toHaveLength(40);
      expect(JSON.stringify(apis).length).toBeLessThan(500_000);
    });

    it('leaves out what is too long to use', () => {
      const long = 'x'.repeat(300);
      const { apis, unused } = quickly(
        spec({
          [`/${long.repeat(2)}`]: { get: json() },
          '/name': { get: { ...json(), parameters: [query(long, { required: true })] } },
          '/many': { get: { ...json(), parameters: Array.from({ length: 101 }, (_, at) => query(`q${at}`)) } },
          '/needy': {
            get: { ...json(), parameters: Array.from({ length: 21 }, (_, at) => query(`q${at}`, { required: true })) },
          },
          '/ok': { get: { ...json(), parameters: [query(long), query('q', { required: true, example: long })] } },
        }),
      );
      expect(unused).toBe(4);
      expect(apis).toMatchObject([{ url: `${ORIGIN}/ok`, params: [{ name: 'q' }] }]);
      expect(apis[0].params![0]).not.toHaveProperty('defaultValue');
    });
  });

  it('names and types parameters', () => {
    const query = (name: string, schema: unknown, rest: object = {}) => ({ name, in: 'query', schema, ...rest });
    const { apis, unused } = parse(
      spec({
        '/a': {
          get: {
            ...json(),
            parameters: [
              query('pageSize', { type: ['null', 'integer'] }),
              query('page_size', { anyOf: [{ type: 'null' }, { type: 'boolean' }] }),
              query('filter', { type: 'object' }),
              query('sort', { type: 'string', default: 'up' }),
              query('kind', { type: 'string', enum: ['x', 'y'] }, { required: true }),
              query('from', { type: 'integer' }, { required: true, examples: { first: { value: '3' } } }),
            ],
          },
        },
        '/b': { get: { ...json(), parameters: [query('filter', { type: 'object' }, { required: true })] } },
        '/c/{undeclared}': { get: json() },
      }),
    );
    expect(unused).toBe(2);
    expect(apis[0].params!.map(({ name, type, queryParamName, defaultValue }) => [name, type, queryParamName, defaultValue])).toEqual([
      ['kind', 'string', 'kind', 'x'],
      ['from', 'number', 'from', 3],
      ['page_size', 'number', 'pageSize', undefined],
      ['page_size_2', 'boolean', 'page_size', undefined],
      ['sort', 'string', 'sort', undefined],
    ]);
  });

  it.each([
    ['/a', { type: 'array', items: {} }, '$'],
    ['/a', { type: 'object', properties: { name: {} } }, '$'],
    ['/a', { type: 'object', properties: { pets: { type: 'array', items: { type: 'object' } } } }, undefined],
    ['/a', { type: 'object', properties: { tags: { type: 'array', items: { type: 'string' } } } }, '$'],
    ['/a/{id}', { type: 'object', properties: { photos: { type: 'array', items: { type: 'object' } } } }, '$'],
    ['/a/{id}', { type: 'object', properties: { items: { type: 'array', items: { type: 'object' } } } }, undefined],
    ['/a', {}, undefined],
    ['/a/{id}', {}, '$'],
  ])('tells a list from a single item: %s %j', (address, schema, expected) => {
    const parameters = address.includes('{') ? [{ name: 'id', in: 'path', required: true, schema: {} }] : [];
    expect(parse(spec({ [address]: { get: { ...json(schema), parameters } } })).apis[0].itemsJsonPath).toBe(expected);
  });
});

describe('published APIs of a site', () => {
  const PETS = [
    { id: 1, name: 'Rex', kind: 'dog' },
    { id: 2, name: 'Tom', kind: 'cat' },
    { id: 3, name: 'Ivy', kind: 'owl' },
  ];
  const pet = { type: 'object', properties: { id: { type: 'integer' }, name: { type: 'string' } } };
  const petId = (example?: number) => ({ name: 'petId', in: 'path', required: true, schema: { type: 'integer', example } });
  const page = ['offset', 'limit'].map((name) => ({ name, in: 'query', schema: { type: 'integer' } }));
  const petSpec = (example?: number) =>
    spec({
      '/api/pets': { get: { summary: 'All pets', parameters: page, ...json({ type: 'array', items: pet }) } },
      '/api/pets/{petId}': { get: { summary: 'One pet', parameters: [petId(example)], ...json(pet) } },
    });

  let web: CyclicSite;
  let home: SiteBlueprint;
  let store: BlueprintStore;
  let dataDir: string;
  let app: Web2McpApp;
  let base: string;
  let close: () => Promise<void>;

  const reply = (body: unknown) => ({ type: 'application/json', html: JSON.stringify(body) });
  const listUrl = () => `${web.baseUrl}/api/pets`;
  const itemUrl = () => `${web.baseUrl}/api/pets/{pet_id}`;
  const load = async () => (await store.getSite('pets'))!;
  const toolOf = (site: SiteBlueprint, url: string) => site.tools.find((tool) => tool.urlTemplate === url)!;

  beforeAll(async () => {
    web = await startCyclicSite();
    home = {
      ...(await discoverSite({ url: `${web.baseUrl}/`, allowLocalhost: true, useHeadless: false })),
      slug: 'pets',
    };
  });

  afterAll(() => web.close());

  beforeEach(async () => {
    web.overrides.clear();
    web.requests.clear();
    for (const one of PETS) web.overrides.set(`/api/pets/${one.id}`, reply(one));
    web.answers.set('/api/pets', (query) => {
      const offset = Number(query.get('offset') ?? 0);
      return reply(PETS.slice(offset, offset + Number(query.get('limit') ?? 9)));
    });
    dataDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'web2mcp-spec-'));
    store = createBlueprintStore(dataDir);
    await store.saveSite(home);
    app = createApp({ store, allowLocalhost: true });
    const server = app.app.listen(0, '127.0.0.1');
    await new Promise((resolve) => server.once('listening', resolve));
    base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
    close = async () => {
      await new Promise((resolve) => server.close(resolve));
      await app.close();
    };
  });

  afterEach(async () => {
    await close();
    await fsp.rm(dataDir, { recursive: true, force: true });
  });

  const post = async (address: string, body: unknown = {}) => {
    const response = await fetch(`${base}/api/${address}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
    return { status: response.status, body: await response.json() };
  };
  const publish = async (example?: number) => {
    web.overrides.set('/openapi.json', reply(petSpec(example)));
    await post('sites/pets/published');
  };
  const add = (apiUrl: string, params?: Record<string, unknown>) =>
    post('sites/pets/tools/from-api', { apiUrl, method: 'GET', params });
  const run = (tool: string, params: Record<string, unknown> = {}) => post(`v1/pets/${tool}`, params);
  const connect = async (query = '') => {
    const client = new Client({ name: 'test', version: '1.0.0' });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp/pets${query}`)));
    return client;
  };

  it('finds a spec behind a catch-all site', async () => {
    const homePage = { html: '<html><body>Welcome</body></html>' };
    for (const file of ['robots.txt', 'sitemap.xml', 'openapi.json', 'swagger.json', 'api/openapi.json', 'api/swagger.json']) {
      web.overrides.set(`/${file}`, homePage);
    }
    web.overrides.set('/v3/api-docs', reply(petSpec(1)));
    const findings = await readPublished(web.baseUrl, { allowLocalhost: true });
    expect(findings).toMatchObject({
      rules: [],
      pages: [],
      spec: { url: `${web.baseUrl}/v3/api-docs`, apis: [{ url: listUrl() }, { url: itemUrl() }], unused: 0 },
    });
    expect(web.total()).toBe(7);
    expect([...web.requests.keys()].filter((address) => address.startsWith('/api/pets'))).toEqual([]);
  });

  it('asks at most ten times on a site that publishes nothing', async () => {
    expect(await readPublished(web.baseUrl, { allowLocalhost: true })).toEqual({ rules: [], pages: [] });
    expect(web.total()).toBe(10);
  });

  it('leaves disallowed specs alone', async () => {
    web.overrides.set('/robots.txt', { html: 'User-agent: *\nDisallow: /openapi.json' });
    web.overrides.set('/openapi.json', reply(petSpec(1)));
    expect((await readPublished(web.baseUrl, { allowLocalhost: true, respectRobots: true }))!.spec).toBeUndefined();
    expect(web.requests.has('/openapi.json')).toBe(false);
  });

  it('replaces unused suggestions on a new reading', () => {
    const suggestion = (name: string, source?: 'published' | 'recorded') => ({
      url: `${ORIGIN}/${name}`,
      method: 'GET',
      statusCode: 0,
      contentType: 'application/json',
      ...(source ? { source } : {}),
    });
    const tool = { ...home.tools[0], sourceMode: 'json_api', urlTemplate: `${ORIGIN}/used` } as ToolSpec;
    const site = {
      ...home,
      tools: [tool],
      capturedApis: [suggestion('seen'), suggestion('used', 'published'), suggestion('old', 'published'), suggestion('mine', 'recorded')],
    };
    const findings = { rules: [], pages: [] };
    const apis = [suggestion('used', 'published'), suggestion('seen', 'published'), suggestion('new', 'published')];
    const updated = addPublished(site, { ...findings, spec: { url: SPEC_URL, apis, unused: 3 } }, 'now');
    expect(updated.capturedApis).toEqual([
      suggestion('seen'),
      suggestion('used', 'published'),
      suggestion('mine', 'recorded'),
      suggestion('new', 'published'),
    ]);
    expect(updated.published).toMatchObject({ specUrl: SPEC_URL, unusedApis: 3 });
    const later = addPublished(updated, findings, 'later');
    expect(later.capturedApis).toEqual(updated.capturedApis);
    expect(later.published).toMatchObject({ readAt: 'later', specUrl: SPEC_URL, unusedApis: 3 });
  });

  it('still records what pages call beside many suggestions', () => {
    const api = (url: string) => ({ url, method: 'GET', statusCode: 200, contentType: 'application/json' });
    const target = Array.from({ length: 40 }, (_, at) => ({ ...api(`/suggested${at}`), source: 'published' as const }));
    mergeCapturedApis(target, Array.from({ length: 35 }, (_, at) => api(`/called${at}`)));
    expect(target).toHaveLength(70);
  });

  it('stores suggestions that survive the schema', async () => {
    await publish(1);
    const site = await load();
    expect(site.capturedApis).toHaveLength(2);
    expect(siteBlueprintSchema.parse(site).capturedApis).toEqual(site.capturedApis);
    expect(siteBlueprintSchema.parse(site).published).toEqual(site.published);
  });

  it('adds a list and a single item as tools', async () => {
    await publish(1);
    const list = await add(listUrl());
    expect(list).toMatchObject({ status: 201, body: { tool: { name: 'fetch_pets_api', kind: 'collection' } } });
    expect(list.body.tool.description).toMatch(/^All pets/);
    const item = await add(itemUrl());
    expect(item).toMatchObject({
      status: 201,
      body: { tool: { name: 'get_pets_api', kind: 'detail', urlTemplate: itemUrl() }, promotedApi: { url: itemUrl() } },
    });
    expect(item.body.tool.params).toMatchObject([{ name: 'pet_id', required: true, defaultValue: 1 }]);
    expect(item.body.tool.fields.filter(({ required }: { required: boolean }) => required)).toHaveLength(1);

    const client = await connect();
    const { tools } = await client.listTools();
    expect(tools.find(({ name }) => name === 'get_pets_api')!.inputSchema).toMatchObject({ required: ['pet_id'] });
    const answer = await client.callTool({ name: 'get_pets_api', arguments: { pet_id: 2 } });
    expect(JSON.parse((answer.content as [{ text: string }])[0].text)).toMatchObject({ ok: true, data: PETS[1] });
    await client.close();
  });

  it('keeps live tools of agents off disallowed addresses', async () => {
    await publish(1);
    await add(itemUrl());
    web.overrides.set('/api/pets/2', { status: 302, location: '/private/2' });
    web.overrides.set('/private/2', reply(PETS[1]));
    web.overrides.set('/api/pets/9', reply(PETS[2]));
    const forbid = (...paths: string[]) =>
      store.mutateSite('pets', (site) => ({
        ...site,
        published: { ...site.published!, rules: paths.map((path) => ({ allow: false, path })) },
      }), {});
    const respect = (respectRobots: boolean) => store.updateSettings({ respectRobots });
    await forbid('/api/pets/9', '/private');

    const client = await connect();
    const coder = await connect('?mode=code');
    const parsed = (answer: unknown) => JSON.parse((answer as { content: [{ text: string }] }).content[0].text);
    const call = async (pet_id: number) =>
      parsed(await client.callTool({ name: 'get_pets_api', arguments: { pet_id } }));
    const script = async (pet_id: number) =>
      parsed(
        await coder.callTool({
          name: 'execute_code',
          arguments: { code: `return await site.get_pets_api({ pet_id: ${pet_id} })` },
        }),
      );

    expect(await call(9)).toMatchObject({ ok: true });
    await respect(true);
    web.requests.clear();
    const before = await load();
    const refusal = "The site's robots.txt asks robots not to open";
    expect(await call(9)).toMatchObject({ ok: false, error: `${refusal} "${web.baseUrl}/api/pets/9"` });
    expect(JSON.stringify(await script(9))).toContain(refusal);
    expect(web.total()).toBe(0);
    expect((await call(2)).error).toContain(refusal);
    expect(web.requests.has('/private/2')).toBe(false);
    expect(await call(1)).toMatchObject({ ok: true });
    expect(await load()).toEqual(before);
    expect((await run('get_pets_api', { pet_id: 9 })).body).toMatchObject({ ok: true });

    await forbid('/api/pets');
    expect(await call(9)).toMatchObject({ ok: true });
    const cut = (rulesCut?: boolean) =>
      store.mutateSite('pets', (site) => ({ ...site, published: { ...site.published!, rulesCut } }), {});
    await cut(true);
    expect(await call(9)).toMatchObject({ ok: true });
    await forbid('/api/pets/9');
    expect((await call(1)).error).toContain(refusal);
    await cut();
    await respect(false);
    expect(await call(9)).toMatchObject({ ok: true });

    await store.mutateSite('pets', (site) => ({
      ...site,
      tools: site.tools.map((tool) => ({ ...tool, params: tool.params.map((param) => ({ ...param, defaultValue: '' })) })),
    }), {});
    expect(await call(1)).toMatchObject({ ok: true });
    await respect(true);
    expect(await call(1)).toMatchObject({ ok: true });
    expect((await call(9)).error).toContain(refusal);
    await Promise.all([client.close(), coder.close()]);
  });

  it('asks for a missing example', async () => {
    await publish();
    expect(await add(itemUrl())).toMatchObject({ status: 422, body: { error: 'Give an example value for: pet_id' } });
    expect(web.requests.has('/api/pets/%7Bpet_id%7D')).toBe(false);
    expect(await add(itemUrl(), { pet_id: 1, other: 2 })).toMatchObject({
      status: 201,
      body: { tool: { params: [{ name: 'pet_id', defaultValue: 1 }] } },
    });
  });

  it('refuses a suggestion that may change data', async () => {
    const entry = (name: string, source?: 'published') => ({
      url: `${web.baseUrl}/api/${name}`,
      method: 'GET',
      statusCode: 0,
      contentType: 'application/json',
      params: [{ name: 'action', type: 'string' as const, description: '', required: true, in: 'query' as const }],
      ...(source ? { source } : {}),
    });
    const capturedApis = [entry('deletePet', 'published'), entry('pets', 'published'), entry('removePet')];
    await store.mutateSite('pets', (site) => ({ ...site, capturedApis }), {});
    web.overrides.set('/api/removePet', reply(PETS));
    web.requests.clear();
    const refused = { status: 422, body: { error: 'This address looks like it changes data, so it was not called' } };
    expect(await add(`${web.baseUrl}/api/deletePet`, { action: 'list' })).toMatchObject(refused);
    expect(await add(listUrl(), { action: 'delete' })).toMatchObject(refused);
    expect(web.total()).toBe(0);
    expect((await add(`${web.baseUrl}/api/removePet`, { action: 'list' })).status).toBe(201);
  });

  it('adds a plain read whose path ends in a doubtful word', async () => {
    const list = { parameters: [], responses: { 200: {} }, operationId: 'getJobRun' };
    web.overrides.set('/openapi.json', reply(spec({ '/api/job/run': { get: list } })));
    web.overrides.set('/api/job/run', reply(PETS));
    const { spec: found } = (await readPublished(web.baseUrl, { allowLocalhost: true }))!;
    expect(found!.apis).toHaveLength(1);
    await store.mutateSite('pets', (site) => ({ ...site, capturedApis: found!.apis }), {});
    expect((await add(`${web.baseUrl}/api/job/run`)).status).toBe(201);
  });

  it('never fills a free path segment with a changing word', async () => {
    const url = `${web.baseUrl}/api/jobs/{step}`;
    const step = { name: 'step', type: 'string' as const, description: '', required: true, in: 'path' as const };
    const entry = { url, method: 'GET', statusCode: 0, contentType: 'application/json', params: [step], source: 'published' as const };
    await store.mutateSite('pets', (site) => ({ ...site, capturedApis: [entry] }), {});
    for (const word of ['log', 'mark-4', 'run', 'delete']) web.overrides.set(`/api/jobs/${word}`, reply(PETS));
    web.requests.clear();
    for (const word of ['run', 'refund', 'delete']) expect((await add(url, { step: word })).status).toBe(422);
    expect(web.total()).toBe(0);

    const added = await add(url, { step: 'log' });
    expect(added.status).toBe(201);
    const { name } = added.body.tool;
    web.requests.clear();
    for (const word of ['run', 'delete', 'deleteAll', 'deleteall']) {
      expect(await run(name, { step: word })).toMatchObject({ status: 403, body: { ok: false } });
    }
    expect(web.total()).toBe(0);
    expect((await run(name, { step: 'mark-4' })).body.ok).toBe(true);
    await store.mutateSite('pets', (site) => ({
      ...site,
      tools: site.tools.map((tool) => ({ ...tool, params: tool.params.map((param) => ({ ...param, defaultValue: 'run' })) })),
    }), {});
    expect((await run(name, { step: 'delete' })).body.ok).toBe(true);
  });

  it('does not damage a tool called with an unknown ID', async () => {
    await publish(1);
    await add(itemUrl());
    const before = await load();
    expect((await run('get_pets_api', { pet_id: 9 })).body).toMatchObject({ ok: false });
    expect(await load()).toEqual(before);

    web.overrides.set('/api/pets/9', reply({ message: 'No such pet' }));
    expect((await run('get_pets_api', { pet_id: 9 })).body).toMatchObject({ ok: false, healed: false });
    expect(await load()).toEqual(before);

    web.overrides.set('/api/pets/1', { status: 404 });
    expect((await run('get_pets_api')).body).toMatchObject({ ok: false });
    const after = await load();
    expect(after).toMatchObject({ status: 'degraded', version: before.version });
    expect(after.tools).toEqual(before.tools);
    expect(web.requests.has('/')).toBe(false);
  });

  it('looks up a query of a JSON tool on the server only', async () => {
    await publish(1);
    await add(itemUrl());
    web.requests.clear();
    expect((await run('get_pets_api', { pet_id: 2, query: 'Rex' })).body).toMatchObject({ ok: true, data: PETS[1] });
    expect(web.total()).toBe(1);
  });

  it('applies offset once', async () => {
    await publish(1);
    await add(listUrl());
    expect((await run('fetch_pets_api', { offset: 1, limit: 1 })).body.data).toMatchObject([PETS[1]]);
  });

  it('filters by hand only what the address does not carry', () => {
    const using = (name: string, place: string, kind = 'collection') =>
      ({ kind, params: [{ name, in: place }] }) as ToolSpec;
    const filters = [applyClientFilters, exported('applyClientFilters')] as Array<typeof applyClientFilters>;
    for (const filter of filters) {
      for (const place of ['query', 'path']) {
        expect(filter(PETS, using('offset', place), { offset: 1 })).toEqual(PETS);
        expect(filter(PETS, using('offset', place, 'search'), { offset: 1 })).toEqual(PETS);
        expect(filter(PETS, using('search', place), { search: 'nothing' })).toEqual(PETS);
        expect(filter(PETS, using('limit', place), { limit: 1 })).toEqual(PETS.slice(0, 1));
        expect(filter(PETS, using('limit', place), { limit: 1, offset: 1 })).toEqual(PETS.slice(1, 2));
      }
    }
  });

  it('keeps a call inside its pattern', async () => {
    await publish(1);
    await add(itemUrl());
    web.requests.clear();
    for (const pet_id of ['.', '..', '']) {
      expect(await run('get_pets_api', { pet_id })).toMatchObject({ status: 403, body: { ok: false } });
    }
    expect(web.total()).toBe(0);
    const pair = { urlTemplate: `${ORIGIN}/a/{x}{y}`, params: ['x', 'y'].map((name) => ({ name, in: 'path' })) };
    expect(() => buildToolRequestUrl(pair as ToolSpec, { x: '.', y: '.' })).toThrow('inside');
    expect(() => buildToolRequestUrl(pair as ToolSpec, { x: '', y: 'b' })).toThrow('"x" must not be empty');
    expect(buildToolRequestUrl(pair as ToolSpec, { x: '../', y: 'b' })).toBe(`${ORIGIN}/a/..%2Fb`);
  });

  const exported = (name: string, scope: Record<string, unknown> = {}) => {
    const { content } = buildPortableExportBundle(home).files.find((file) => file.path === 'server.mjs')!;
    const start = content.indexOf(`function ${name}(`);
    const source = content.slice(start, content.indexOf('\n}\n', start) + 2);
    return new Function(...Object.keys(scope), `${source} return ${name};`)(...Object.values(scope));
  };

  it('keeps exported repairs only from the page the tool was made for', () => {
    const tool = { params: [{ name: 'slug', in: 'path', defaultValue: 'a' }, { name: 'limit', in: 'filter' }] };
    const blueprint = { tools: ['old'] as unknown[] };
    const keepRepair = exported('keepRepair', { blueprint });
    keepRepair(0, tool, { slug: 'b' });
    expect(blueprint.tools).toEqual(['old']);
    keepRepair(0, tool, { slug: 'a', limit: 2 });
    expect(blueprint.tools).toEqual([tool]);
  });

  it('follows the same rules in the exported server', () => {
    const take = exported;
    const params = [{ name: 'pet_id', in: 'path' }, { name: 'offset', in: 'query' }];
    const tool = { kind: 'collection', urlTemplate: `${ORIGIN}/pets/{pet_id}`, params };
    expect(take('buildToolRequestUrl')(tool, { pet_id: 2, offset: 1 })).toBe(`${ORIGIN}/pets/2?offset=1`);
    expect(() => take('buildToolRequestUrl')(tool, { pet_id: '..' })).toThrow('inside');
    expect(() => take('buildToolRequestUrl')(tool, { pet_id: '' })).toThrow('must not be empty');
    expect(take('applyClientFilters')(PETS, tool, { offset: 1 })).toEqual(PETS);
    expect(take('applyClientFilters')(PETS, { ...tool, params: [] }, { offset: 1 })).toEqual(PETS.slice(1));
  });

  it('sends no saved headers to another host', async () => {
    const sent: Array<[string, string | null]> = [];
    const stubs = {
      fetchImpl: (async (input, init) => {
        sent.push([String(input), new Headers(init?.headers).get('cookie')]);
        return new Response(JSON.stringify(PETS[0]), { headers: { 'content-type': 'application/json' } });
      }) as typeof fetch,
      lookupImpl: (async () => [{ address: '93.184.216.34', family: 4 }]) as never,
    };
    const site = { ...home, headers: { Cookie: 'session=made-up-value' }, allowLocalhost: false };
    const [api] = parse(
      spec({ '/pets/{petId}': { get: { parameters: [petId(1)], ...json(pet) } } }, { servers: [{ url: 'https://api.other.test' }] }),
    ).apis;
    const { tool } = await promoteCapturedApiToTool(api, { ...stubs, headers: site.headers, siteOrigin: site.origin });
    const blueprint = { ...site, tools: [tool] };
    const result = await executeTool({ blueprint, toolName: tool.name, params: { pet_id: 2 }, fetchOptions: stubs });
    expect(result.ok).toBe(true);
    expect(sent).toEqual([
      ['https://api.other.test/pets/1', null],
      ['https://api.other.test/pets/2', null],
    ]);
  });

  it('shows agents no suggestions', async () => {
    await publish(1);
    await add(itemUrl());
    await store.saveSite({
      ...(await load()),
      capturedApis: [...(await load()).capturedApis!, { url: listUrl(), method: 'GET', statusCode: 200, contentType: 'x' }],
    });
    const client = await connect();
    const { contents } = await client.readResource({ uri: 'site://pets/spec' });
    const agentView = JSON.parse((contents[0] as { text: string }).text) as SiteBlueprint;
    const exported = JSON.parse(
      buildPortableExportBundle(await load()).files.find((file) => file.path === 'blueprint.json')!.content,
    ) as SiteBlueprint;
    await client.close();
    for (const view of [agentView, exported]) {
      expect(view.capturedApis).toEqual([{ url: listUrl(), method: 'GET', statusCode: 200, contentType: 'x' }]);
      expect(view.published).toBeUndefined();
      expect(toolOf(view, itemUrl()).name).toBe('get_pets_api');
    }
  });
});
