import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { API_V1_ROUTES } from '../../../src/api/routes.ts';

const artifactUrl = new globalThis.URL(
  '../../../docs/api/openapi-v1.json',
  import.meta.url,
);

function readArtifact() {
  return JSON.parse(readFileSync(artifactUrl, 'utf8'));
}

function routerPath(openapiPath) {
  return openapiPath.replaceAll(/\{([^}]+)\}/gu, ':$1');
}

function sortedRoutes(routes) {
  return routes.toSorted((left, right) =>
    `${left.path} ${left.method}`.localeCompare(
      `${right.path} ${right.method}`,
    ),
  );
}

describe('OpenAPI v1 artifact', () => {
  it('parses as OpenAPI 3.1 with the frozen v1 security boundary', () => {
    const artifact = readArtifact();

    expect(artifact.openapi).toBe('3.1.0');
    expect(artifact.info.version).toBe('v1');
    expect(artifact.security).toEqual([{ accessJwt: [] }]);
    expect(artifact.components.securitySchemes.accessJwt).toMatchObject({
      type: 'apiKey',
      in: 'header',
      name: 'Cf-Access-Jwt-Assertion',
    });
  });

  it('contains every frozen router operation and no unmounted route', () => {
    const artifact = readArtifact();
    const operations = Object.entries(artifact.paths).flatMap(
      ([path, pathItem]) =>
        Object.entries(pathItem).map(([method, operation]) => ({
          method: method.toUpperCase(),
          path: routerPath(path),
          operationId: operation.operationId,
          security: operation.security ?? artifact.security,
          responses: operation.responses,
        })),
    );

    expect(
      sortedRoutes(operations.map(({ method, path }) => ({ method, path }))),
    ).toEqual(sortedRoutes(API_V1_ROUTES));
    for (const operation of operations) {
      expect(operation.operationId).toEqual(expect.any(String));
      expect(operation.security).toEqual([{ accessJwt: [] }]);
      expect(Object.keys(operation.responses).length).toBeGreaterThan(0);
    }
  });

  it('pins the v1 envelopes, list bounds, and strict assessment trigger', () => {
    const artifact = readArtifact();

    expect(artifact.components.schemas.SuccessEnvelope.required).toEqual([
      'apiVersion',
      'status',
      'data',
    ]);
    expect(
      artifact.components.schemas.ErrorEnvelope.properties.error.properties.code
        .enum,
    ).toEqual([
      'authentication-required',
      'access-denied',
      'rate-limit-exceeded',
      'configuration-error',
      'invalid-request',
      'method-not-allowed',
      'route-not-found',
      'resource-not-found',
      'internal-error',
    ]);
    expect(artifact.components.parameters.ListLimit.schema).toMatchObject({
      type: 'integer',
      minimum: 1,
      maximum: 100,
      default: 50,
    });
    expect(artifact.components.parameters.Cursor).toMatchObject({
      name: 'cursor',
      in: 'query',
      required: false,
      schema: {
        type: 'string',
        minLength: 1,
        maxLength: 1024,
      },
    });
    for (const path of ['/api/v1/reports', '/api/v1/assessments']) {
      const operation = artifact.paths[path].get;
      expect(operation.parameters).toContainEqual({
        $ref: '#/components/parameters/Cursor',
      });
      const dataSchema =
        operation.responses['200'].content['application/json'].schema.allOf[1]
          .properties.data;
      expect(dataSchema.required).toContain('nextCursor');
      expect(dataSchema.properties.nextCursor.type).toEqual(['string', 'null']);
    }
    expect(
      artifact.paths['/api/v1/assessments'].post.requestBody.content[
        'application/json'
      ].schema,
    ).toMatchObject({
      required: ['policyDomain'],
      additionalProperties: false,
    });
  });

  it('defines a satisfiable closed assessment detail schema', () => {
    const schemas = readArtifact().components.schemas;
    const summary = schemas.AssessmentSummary;
    const detail = schemas.Assessment;

    expect(summary.additionalProperties).toBe(false);
    expect(detail.allOf).toBeUndefined();
    expect(detail.required).toEqual([...summary.required, 'findings']);
    expect(detail.properties).toMatchObject(summary.properties);
    expect(detail.properties.findings).toEqual({
      type: 'array',
      items: { $ref: '#/components/schemas/Finding' },
    });
    expect(detail.additionalProperties).toBe(false);
  });

  it('freezes the raw import and archive reprocess contracts', () => {
    const artifact = readArtifact();
    const importOperation = artifact.paths['/api/v1/reports/import'].post;
    const reprocessOperation = artifact.paths['/api/v1/reports/reprocess'].post;

    expect(Object.keys(importOperation.requestBody.content).toSorted()).toEqual(
      [
        'application/gzip',
        'application/json',
        'application/xml',
        'application/zip',
        'message/rfc822',
        'text/xml',
      ],
    );
    expect(reprocessOperation.parameters).toEqual([]);
    expect(
      reprocessOperation.requestBody.content['application/json'].schema,
    ).toMatchObject({
      required: ['objectKey'],
      additionalProperties: false,
    });
    expect(artifact.components.schemas.ImportOutcome).toMatchObject({
      required: [
        'source',
        'objectKey',
        'detectedFormat',
        'rawSize',
        'sha256',
        'queued',
        'rejectedReason',
      ],
      additionalProperties: false,
    });
  });

  it('defines the field-complete overview, source-decision, and alert-window shapes', () => {
    const schemas = readArtifact().components.schemas;

    expect(schemas.Overview).toMatchObject({
      required: [
        'monitoredDomains',
        'messageVolume',
        'alignedPassRate',
        'sendingSources',
        'attention',
        'recentActivity',
      ],
      additionalProperties: false,
    });
    expect(schemas.OverviewAttentionItem.properties.state.enum).toEqual([
      'action-needed',
      'could-not-check',
      'stale',
      'unchecked',
    ]);
    expect(
      schemas.SourceBulkDecisionRequest.properties.sourceIps,
    ).toMatchObject({
      minItems: 1,
      maxItems: 100,
      uniqueItems: true,
    });
    expect(schemas.SourceDecisionPatch).toMatchObject({
      minProperties: 1,
      additionalProperties: false,
    });
    expect(schemas.SourceDecisionRecord.required).toContain('decidedAt');
    expect(schemas.AlertRuleConfigV1.required).toEqual(
      expect.arrayContaining(['baselineWindowDays', 'comparisonWindowDays']),
    );
    expect(schemas.AlertRuleConfigV1.properties.baselineWindowDays).toEqual({
      type: ['integer', 'null'],
      minimum: 1,
    });
  });

  it('describes the mounted streaming export operation and bounded inputs', () => {
    const artifact = readArtifact();
    const operation = artifact.paths['/api/v1/export'].get;
    const parameters = Object.fromEntries(
      operation.parameters.map((parameter) => [
        parameter.name,
        parameter.schema,
      ]),
    );

    expect(operation.operationId).toBe('exportData');
    expect(parameters.resource.enum).toEqual([
      'reports',
      'sources',
      'findings',
    ]);
    expect(parameters.format.enum).toEqual(['csv', 'json']);
    expect(parameters.limit).toMatchObject({
      minimum: 1,
      maximum: 100_000,
      default: 10_000,
    });
    expect(Object.keys(operation.responses['200'].content).toSorted()).toEqual([
      'application/json',
      'text/csv',
    ]);
    expect(
      artifact.components.schemas.ExportReport.properties.schema_generation
        .enum,
    ).toEqual(['rfc7489', 'rfc9990', 'rfc8460']);
  });

  it('defines field-complete scheduled-export request and response schemas', () => {
    const artifact = readArtifact();
    const schemas = artifact.components.schemas;
    const collection = artifact.paths['/api/v1/scheduled-exports'];
    const detail = artifact.paths['/api/v1/scheduled-exports/{scheduleId}'];
    const download =
      artifact.paths[
        '/api/v1/scheduled-exports/{scheduleId}/artifacts/{artifactId}'
      ].get;

    expect(schemas.ExportScope.oneOf).toHaveLength(2);
    expect(schemas.ExportCadence).toMatchObject({
      required: ['unit', 'interval', 'atUtc'],
      additionalProperties: false,
    });
    expect(schemas.ExportCadence.properties.dayOfMonth.maximum).toBe(28);
    expect(schemas.ExportSchedule.required).toEqual(
      expect.arrayContaining([
        'scheduleId',
        'scope',
        'cadence',
        'anchorAt',
        'enabled',
      ]),
    );
    expect(schemas.ExportRun.required).toEqual(
      expect.arrayContaining([
        'tenantId',
        'scheduleId',
        'periodKey',
        'failedAt',
        'failureDetail',
      ]),
    );
    expect(schemas.ExportRun.properties).not.toHaveProperty('tenant_id');
    expect(
      collection.post.requestBody.content['application/json'].schema.properties
        .scope,
    ).toEqual({ $ref: '#/components/schemas/ExportScope' });
    const nullableAlertChannel = {
      oneOf: [
        { $ref: '#/components/schemas/AlertChannelId' },
        { type: 'null' },
      ],
    };
    expect(
      collection.post.requestBody.content['application/json'].schema.properties
        .emailChannelId,
    ).toEqual(nullableAlertChannel);
    expect(
      detail.patch.requestBody.content['application/json'].schema.properties
        .emailChannelId,
    ).toEqual(nullableAlertChannel);
    expect(schemas.ExportSchedule.properties.emailChannelId).toEqual(
      nullableAlertChannel,
    );
    expect(schemas.ScheduleId).toEqual({
      type: 'string',
      minLength: 1,
      maxLength: 128,
      pattern: '^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$',
    });
    expect(schemas.ArtifactId).toEqual(schemas.ScheduleId);
    expect(artifact.components.parameters.ScheduleIdPath).toMatchObject({
      name: 'scheduleId',
      in: 'path',
      required: true,
      schema: { $ref: '#/components/schemas/ScheduleId' },
    });
    expect(artifact.components.parameters.ArtifactIdPath).toMatchObject({
      name: 'artifactId',
      in: 'path',
      required: true,
      schema: { $ref: '#/components/schemas/ArtifactId' },
    });
    expect(collection.get.parameters).toEqual([
      { $ref: '#/components/parameters/ListLimit' },
      { $ref: '#/components/parameters/Cursor' },
    ]);
    expect(detail.get.parameters).toEqual([
      { $ref: '#/components/parameters/ScheduleIdPath' },
      { $ref: '#/components/parameters/ListLimit' },
      { $ref: '#/components/parameters/Cursor' },
    ]);
    for (const operation of [detail.patch, detail.delete]) {
      expect(operation.parameters).toEqual([
        { $ref: '#/components/parameters/ScheduleIdPath' },
      ]);
    }
    expect(download.parameters).toEqual([
      { $ref: '#/components/parameters/ScheduleIdPath' },
      { $ref: '#/components/parameters/ArtifactIdPath' },
    ]);
    expect(download.responses['200'].description).toContain('stakeholder');
    expect(download.responses['200'].description).not.toContain('summary');
    const listData =
      schemas.ScheduledExportListEnvelope.allOf[1].properties.data;
    expect(listData.required).toEqual(['schedules', 'nextCursor']);
    expect(listData.properties.schedules.maxItems).toBe(100);
    expect(listData.properties.nextCursor).toMatchObject({
      type: ['string', 'null'],
      maxLength: 1024,
    });
    const detailData =
      schemas.ScheduledExportDetailEnvelope.allOf[1].properties.data;
    expect(detailData.required).toEqual([
      'schedule',
      'runs',
      'artifacts',
      'nextCursor',
    ]);
    expect(detailData.properties.runs.maxItems).toBe(100);
    expect(detailData.properties.artifacts.maxItems).toBe(100);
    expect(
      collection.get.responses['200'].content['application/json'].schema.$ref,
    ).toBe('#/components/schemas/ScheduledExportListEnvelope');
    expect(
      collection.post.responses['201'].content['application/json'].schema.$ref,
    ).toBe('#/components/schemas/ScheduledExportScheduleEnvelope');
    expect(
      detail.get.responses['200'].content['application/json'].schema.$ref,
    ).toBe('#/components/schemas/ScheduledExportDetailEnvelope');
    expect(
      detail.patch.responses['200'].content['application/json'].schema.$ref,
    ).toBe('#/components/schemas/ScheduledExportScheduleEnvelope');
    expect(
      detail.delete.responses['200'].content['application/json'].schema.$ref,
    ).toBe('#/components/schemas/ScheduledExportDeleteEnvelope');
    expect(
      download.responses['200'].content['application/octet-stream'],
    ).toBeDefined();
  });

  it('defines the complete delegation exit bundle schema', () => {
    const artifact = readArtifact();
    const bundle = artifact.components.schemas.DelegationExitBundle;
    const response =
      artifact.paths['/api/v1/domains/{domain}/exit'].get.responses['200'];

    expect(bundle).toMatchObject({
      required: [
        'domain',
        'directRecords',
        'retainedData',
        'procedure',
        'navigation',
        'requiresPlatformCooperation',
      ],
      additionalProperties: false,
    });
    expect(bundle.properties.directRecords).toMatchObject({
      type: 'array',
      minItems: 3,
      maxItems: 3,
    });
    expect(
      response.content['application/json'].schema.allOf[1].properties.data
        .properties.bundle,
    ).toEqual({ $ref: '#/components/schemas/DelegationExitBundle' });
  });

  it('describes the mounted TLS-RPT analytics operation and response shape', () => {
    const artifact = readArtifact();
    const operation = artifact.paths['/api/v1/tls'].get;
    const range = operation.parameters.find(
      (parameter) => parameter.name === 'rangeDays',
    );
    const analytics = artifact.components.schemas.TlsRptAnalytics;

    expect(operation.operationId).toBe('getTlsRptAnalytics');
    expect(operation.parameters[0]).toEqual({
      $ref: '#/components/parameters/PolicyDomain',
    });
    expect(range.schema).toEqual({
      type: 'integer',
      enum: [7, 30, 90],
      default: 30,
    });
    expect(analytics.required).toEqual([
      'policyDomain',
      'receivedSince',
      'totals',
      'timeSeries',
      'failureTypes',
      'failingMxHosts',
      'reporters',
    ]);
    expect(
      operation.responses['200'].content['application/json'].schema.allOf[1]
        .properties.data.required,
    ).toEqual(['analytics', 'rangeDays']);
  });

  it('documents report filters before the bounded report-surface query', () => {
    const operation = readArtifact().paths['/api/v1/report-surface'].get;
    expect(
      operation.parameters.map((parameter) => parameter.$ref ?? parameter.name),
    ).toEqual([
      '#/components/parameters/PolicyDomain',
      'limit',
      'reporter',
      'reportType',
      'periodStart',
      'periodEnd',
    ]);
  });
});
