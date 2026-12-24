import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { describe, expect, it } from "vitest";

import {
  parseAggregateReport,
  parseAggregateReportStream,
  stringChunks,
} from "../../../src/ingest/parse/aggregate";

const CURRENT_XML = `<?xml version="1.0"?>
<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">
  <version>1.0</version>
  <report_metadata>
    <org_name>Synthetic Mail Desk</org_name>
    <email>reports@reporter.example.invalid</email>
    <report_id>synthetic-current-001</report_id>
    <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
    <generator>Synthetic Parser Fixture</generator>
  </report_metadata>
  <policy_published>
    <domain>example.invalid</domain>
    <p>None</p><sp>Quarantine</sp><np>ReJeCt</np>
    <adkim>R</adkim><aspf>S</aspf><discovery_method>TreeWalk</discovery_method>
    <testing>Y</testing><fo>1:d</fo><psd>n</psd>
  </policy_published>
  <record>
    <row><source_ip>2001:0db8:0000:0000:0000:0000:0000:0001</source_ip><count>3</count>
      <policy_evaluated><disposition>PASS</disposition><dkim>PaSs</dkim><spf>FAIL</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.invalid</header_from></identifiers>
    <auth_results>
      <dkim><domain>example.invalid</domain><selector>a</selector><result>PASS</result></dkim>
      <dkim><domain>example.invalid</domain><selector>b</selector><result>FAIL</result></dkim>
      <spf><domain>example.invalid</domain><scope>MFROM</scope><result>Pass</result></spf>
    </auth_results>
  </record>
</feedback>`;

const LEGACY_XML = `<?xml version="1.0"?>
<feedback>
  <report_metadata>
    <email>reports@reporter.example.invalid</email>
    <org_name>Synthetic Mail Desk</org_name>
    <report_id>synthetic-legacy-001</report_id>
    <date_range><end>1787011200</end><begin>1786924800</begin></date_range>
  </report_metadata>
  <policy_published>
    <domain>example.invalid</domain><p>none</p><pct>50</pct>
  </policy_published>
  <record>
    <row><source_ip>192.0.2.1</source_ip><count>1</count>
      <policy_evaluated><disposition>none</disposition><dkim>fail</dkim><spf>pass</spf></policy_evaluated>
    </row>
    <identifiers><header_from>example.invalid</header_from></identifiers>
    <auth_results>
      <dkim><domain>example.invalid</domain><result>pass</result></dkim>
      <spf><domain>example.invalid</domain><result>pass</result></spf>
      <spf><domain>example.invalid</domain><result>softfail</result></spf>
    </auth_results>
  </record>
</feedback>`;

const EXTENSIONS_XML = readFileSync(
  fileURLToPath(new URL("../../fixtures/ingest/rfc9990-extensions.xml", import.meta.url)),
  "utf8",
);

describe("DMARC aggregate parser", () => {
  it("parses current-schema fields and keeps disposition pass distinct", () => {
    const result = parseAggregateReport(CURRENT_XML);

    expect(result.ok).toBe(true);
    expect(result.error).toBeNull();
    expect(result.schemaGeneration).toBe("rfc9990");
    expect(result.data?.reportMetadata.generator).toBe("Synthetic Parser Fixture");
    expect(result.data?.policyPublished).toMatchObject({
      p: "none",
      sp: "quarantine",
      np: "reject",
      psd: "n",
      discoveryMethod: "treewalk",
      testing: "y",
      fo: "1:d",
      pct: null,
    });
    expect(result.data?.records[0]?.row.policyEvaluated.disposition).toBe("pass");
    expect(result.data?.records[0]?.authResults.dkim).toHaveLength(2);
    expect(result.data?.records[0]?.authResults.spf).toHaveLength(1);
  });

  it("parses unnamespaced legacy reports with optional selectors and repeated SPF", () => {
    const result = parseAggregateReport(LEGACY_XML);

    expect(result.ok).toBe(true);
    expect(result.schemaGeneration).toBe("rfc7489");
    expect(result.data?.policyPublished.pct).toBe(50);
    expect(result.data?.records[0]?.authResults.dkim[0]?.selector).toBeNull();
    expect(result.data?.records[0]?.authResults.spf).toHaveLength(2);
    expect(result.warnings.some((warning) => warning.code === "missing-selector")).toBe(true);
  });

  it("retains a current-schema report with a missing required selector as a warned malformed shape", () => {
    const result = parseAggregateReport(CURRENT_XML.replace("<selector>a</selector>", ""));

    expect(result.ok).toBe(true);
    expect(result.schemaGeneration).toBe("rfc9990");
    expect(result.data?.records[0]?.authResults.dkim[0]?.selector).toBeNull();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "missing-selector" })]),
    );
  });

  it("preserves namespaced RFC 9990 file and record extension elements", () => {
    const result = parseAggregateReport(EXTENSIONS_XML);

    expect(result.ok).toBe(true);
    expect(result.data?.extensions).toEqual([
      {
        local: "file-data",
        namespace: "urn:example:aggregate-extension",
        attributes: { source: "synthetic" },
        text: null,
        children: [
          {
            local: "detail",
            namespace: "urn:example:aggregate-extension",
            attributes: {},
            text: "preserve file data",
            children: [],
          },
        ],
      },
    ]);
    expect(result.data?.records[0]?.extensions).toEqual([
      {
        local: "record-data",
        namespace: "urn:example:aggregate-extension",
        attributes: { source: "synthetic" },
        text: null,
        children: [
          {
            local: "detail",
            namespace: "urn:example:aggregate-extension",
            attributes: {},
            text: "preserve record data",
            children: [],
          },
        ],
      },
    ]);
  });

  it("does not let extension descendants overwrite normal DMARC record fields", () => {
    const source = EXTENSIONS_XML.replace(
      "<sample:detail>preserve record data</sample:detail>",
      [
        "<sample:detail>preserve record data</sample:detail>",
        "<sample:row><sample:source_ip>203.0.113.99</sample:source_ip><sample:count>99</sample:count></sample:row>",
        "<sample:identifiers><sample:header_from>extension.example.invalid</sample:header_from></sample:identifiers>",
        "<sample:auth_results><sample:dkim><sample:domain>extension.example.invalid</sample:domain><sample:selector>extension</sample:selector><sample:result>fail</sample:result></sample:dkim></sample:auth_results>",
      ].join(""),
    );

    const result = parseAggregateReport(source);

    expect(result.ok).toBe(true);
    expect(result.data?.records[0]?.row).toMatchObject({ sourceIp: "192.0.2.1", count: 1 });
    expect(result.data?.records[0]?.identifiers.headerFrom).toBe("example.invalid");
    expect(result.data?.records[0]?.authResults.dkim).toEqual([
      expect.objectContaining({ domain: "example.invalid", selector: "synthetic", result: "pass" }),
    ]);
  });

  it("rejects malformed extension XML without treating it as a preserved report", () => {
    const result = parseAggregateReport(
      EXTENSIONS_XML.replace("</sample:file-data>", "</sample:wrong-close>"),
    );

    expect(result.ok).toBe(false);
    expect(result.data?.extensions).toEqual([expect.objectContaining({ local: "file-data" })]);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-parse-error" })]),
    );
  });

  it("normalises IPv6, language attributes, empty elements, enums, and open reason types", () => {
    const result = parseAggregateReport(`
      <feedback>
        <report_metadata>
          <org_name lang="en">Synthetic Mail Desk</org_name>
          <email>reports@reporter.example.invalid</email>
          <report_id>synthetic-normalisation-001</report_id>
          <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
        </report_metadata>
        <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
        <record>
          <row><source_ip>0:0:0:0:0:FFFF:C000:0201</source_ip><count>1</count>
            <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf>
              <reason><type>ARC</type><comment lang="en">note</comment></reason>
            </policy_evaluated>
          </row>
          <identifiers><header_from>example.invalid</header_from><envelope_from></envelope_from></identifiers>
          <auth_results><dkim><domain>example.invalid</domain><selector></selector><result>PASS</result></dkim></auth_results>
        </record>
      </feedback>`);

    expect(result.ok).toBe(true);
    expect(result.data?.reportMetadata.orgName).toBe("Synthetic Mail Desk");
    expect(result.data?.records[0]?.row.sourceIp).toBe("::ffff:192.0.2.1");
    expect(result.data?.records[0]?.identifiers.envelopeFrom).toBeNull();
    expect(result.data?.records[0]?.authResults.dkim[0]?.selector).toBeNull();
    expect(result.data?.records[0]?.row.policyEvaluated.reasons[0]).toMatchObject({
      type: "arc",
      comment: "note",
    });
    expect(result.warnings.map((warning) => warning.code)).toEqual(
      expect.arrayContaining([
        "lang-attribute-unwrapped",
        "ipv6-normalized",
        "empty-element",
        "unknown-reason-type",
      ]),
    );
  });

  it("retains unknown enum tokens without turning a report into an internal failure", () => {
    const result = parseAggregateReport(`
      <feedback>
        <report_metadata><report_id>synthetic-unknown-enum-001</report_id>
          <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
        </report_metadata>
        <policy_published><domain>example.invalid</domain><p>never-defined-policy</p></policy_published>
        <record><row><source_ip>192.0.2.1</source_ip><count>1</count>
          <policy_evaluated><disposition>never-defined-disposition</disposition>
            <dkim>never-defined-result</dkim><spf>never-defined-result</spf>
          </policy_evaluated></row>
          <identifiers><header_from>example.invalid</header_from></identifiers>
          <auth_results><dkim><domain>example.invalid</domain><result>never-defined-result</result></dkim>
            <spf><domain>example.invalid</domain><scope>never-defined-scope</scope>
              <result>never-defined-result</result></spf>
          </auth_results>
        </record>
      </feedback>`);

    expect(result.ok).toBe(true);
    expect(result.data?.policyPublished.p).toBe("never-defined-policy");
    expect(result.data?.records[0]?.row.policyEvaluated).toMatchObject({
      disposition: "never-defined-disposition",
      dkim: "never-defined-result",
      spf: "never-defined-result",
    });
    expect(result.data?.records[0]?.authResults).toMatchObject({
      dkim: [expect.objectContaining({ result: "never-defined-result" })],
      spf: [
        expect.objectContaining({ scope: "never-defined-scope", result: "never-defined-result" }),
      ],
    });
  });

  it("preserves duplicate external report identifiers for caller-level deduplication", () => {
    const report = (schema) => `
      <feedback${schema}><report_metadata><report_id>synthetic-duplicate-001</report_id>
        <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
      </report_metadata><policy_published><domain>example.invalid</domain><p>none</p></policy_published>
      </feedback>`;

    const legacy = parseAggregateReport(report(""));
    const current = parseAggregateReport(report(' xmlns="urn:ietf:params:xml:ns:dmarc-2.0"'));

    expect(legacy.ok).toBe(true);
    expect(current.ok).toBe(true);
    expect(legacy.data?.reportMetadata.reportId).toBe("synthetic-duplicate-001");
    expect(current.data?.reportMetadata.reportId).toBe("synthetic-duplicate-001");
  });

  it("returns a non-throwing structured result for an empty body", () => {
    const result = parseAggregateReport("");

    expect(result.ok).toBe(false);
    expect(result.data).toBeNull();
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "empty-document" })]),
    );
  });

  it("retains bounded period values and warns when the range is inverted", () => {
    const result = parseAggregateReport(
      CURRENT_XML.replace(
        "<begin>1786924800</begin><end>1787011200</end>",
        "<begin>1787011200</begin><end>1786924800</end>",
      ),
    );

    expect(result.ok).toBe(true);
    expect(result.data?.reportMetadata.dateRange).toEqual({
      begin: 1787011200,
      end: 1786924800,
    });
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "invalid-period" })]),
    );
  });

  it("does not process DTD entities", () => {
    const result = parseAggregateReport(
      '<!DOCTYPE feedback [<!ENTITY x "expanded">]><feedback><report_metadata><org_name>&x;</org_name></report_metadata></feedback>',
    );

    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-parse-error" })]),
    );
  });

  it("rejects a feedback-shaped root in an unrelated namespace", () => {
    const result = parseAggregateReport(
      '<x:feedback xmlns:x="urn:example:unrelated"><x:report_metadata/><x:policy_published/></x:feedback>',
    );

    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-root-namespace" })]),
    );
  });

  it("accepts async chunks without requiring a full-document parser buffer", async () => {
    const result = await parseAggregateReportStream(
      (async function* () {
        yield CURRENT_XML.slice(0, 90);
        yield CURRENT_XML.slice(90, 260);
        yield CURRENT_XML.slice(260);
      })(),
    );

    expect(result.ok).toBe(true);
    expect(result.data?.reportMetadata.reportId).toBe("synthetic-current-001");
  });

  it("retains the current schema generation when a stream fails mid-report", async () => {
    const result = await parseAggregateReportStream(
      (async function* () {
        yield '<feedback xmlns="urn:ietf:params:xml:ns:dmarc-2.0">';
        throw new Error("synthetic stream failure");
      })(),
    );

    expect(result.ok).toBe(false);
    expect(result.schemaGeneration).toBe("rfc9990");
    expect(result.error).toContain("synthetic stream failure");
  });

  it("does not split a surrogate pair between string chunks", () => {
    const chunks = [...stringChunks(`${"x".repeat(16_383)}😀`)];

    expect(chunks).toEqual(["x".repeat(16_383), "😀"]);
  });

  it("fails closed when XML nesting exceeds the parser ceiling", () => {
    const depth = 80;
    const nested = `${"<x>".repeat(depth)}value${"</x>".repeat(depth)}`;
    const result = parseAggregateReport(`<feedback>${nested}</feedback>`);

    expect(result.ok).toBe(false);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-depth-exceeded" })]),
    );
  });

  it("stops consuming input as soon as the XML nesting ceiling is crossed", () => {
    let consumedAfterBoundary = false;
    const source = (function* () {
      yield `<feedback>${"<x>".repeat(65)}`;
      consumedAfterBoundary = true;
      yield `${"</x>".repeat(65)}</feedback>`;
    })();

    const result = parseAggregateReport(source);

    expect(result.ok).toBe(false);
    expect(consumedAfterBoundary).toBe(false);
    expect(result.warnings).toEqual(
      expect.arrayContaining([expect.objectContaining({ code: "xml-depth-exceeded" })]),
    );
  });

  it("caps routine benign parseWarnings at 256 with a truncation marker instead of throwing", () => {
    const records = Array.from(
      { length: 300 },
      (_, index) =>
        `<record><row><source_ip>192.0.2.${String(index % 255)}</source_ip><count>1</count><policy_evaluated><disposition>NONE</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated></row><identifiers><header_from>example.invalid</header_from></identifiers><auth_results><dkim><domain>example.invalid</domain><result>pass</result></dkim></auth_results></record>`,
    ).join("");
    const xml = `<feedback><report_metadata><org_name>Reporter</org_name><email>r@example.invalid</email><report_id>many-warnings</report_id><date_range><begin>1786924800</begin><end>1787011200</end></date_range></report_metadata><policy_published><domain>example.invalid</domain><p>none</p></policy_published>${records}</feedback>`;

    const result = parseAggregateReport(xml);

    expect(result.ok).toBe(true);
    expect(result.data?.records).toHaveLength(300);
    expect(result.warnings).toHaveLength(256);
    expect(result.warnings.at(-1)).toMatchObject({ code: "parse-warnings-truncated" });
  });

  it("bounds report_metadata error count and length", () => {
    const errors = Array.from(
      { length: 100 },
      (_, index) => `<error>${String(index)}-${"e".repeat(2000)}</error>`,
    ).join("");
    const xml = `<feedback><report_metadata><org_name>Reporter</org_name><email>r@example.invalid</email><report_id>many-errors</report_id><date_range><begin>1786924800</begin><end>1787011200</end></date_range>${errors}</report_metadata><policy_published><domain>example.invalid</domain><p>none</p></policy_published></feedback>`;

    const result = parseAggregateReport(xml);

    expect(result.ok).toBe(true);
    expect(result.data?.reportMetadata.errors.length).toBeLessThanOrEqual(64);
    for (const item of result.data?.reportMetadata.errors ?? []) {
      expect(item.length).toBeLessThanOrEqual(512);
    }
  });

  it("caps oversized record counts to the per-row ceiling with a warning while keeping normal counts intact", () => {
    const xml = `<feedback>
      <report_metadata>
        <org_name>Reporter</org_name>
        <email>reports@reporter.example.invalid</email>
        <report_id>capped-counts-001</report_id>
        <date_range><begin>1786924800</begin><end>1787011200</end></date_range>
      </report_metadata>
      <policy_published><domain>example.invalid</domain><p>none</p></policy_published>
      <record>
        <row><source_ip>192.0.2.1</source_ip><count>${String(Number.MAX_SAFE_INTEGER)}</count>
          <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
        </row>
        <identifiers><header_from>example.invalid</header_from></identifiers>
        <auth_results><dkim><domain>example.invalid</domain><selector>s1</selector><result>pass</result></dkim></auth_results>
      </record>
      <record>
        <row><source_ip>192.0.2.2</source_ip><count>99999999999999999999</count>
          <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
        </row>
        <identifiers><header_from>example.invalid</header_from></identifiers>
        <auth_results><dkim><domain>example.invalid</domain><selector>s1</selector><result>pass</result></dkim></auth_results>
      </record>
      <record>
        <row><source_ip>192.0.2.3</source_ip><count>42</count>
          <policy_evaluated><disposition>none</disposition><dkim>pass</dkim><spf>pass</spf></policy_evaluated>
        </row>
        <identifiers><header_from>example.invalid</header_from></identifiers>
        <auth_results><dkim><domain>example.invalid</domain><selector>s1</selector><result>pass</result></dkim></auth_results>
      </record>
    </feedback>`;

    const result = parseAggregateReport(xml);

    expect(result.ok).toBe(true);
    expect(result.data?.records.map((record) => record.row.count)).toEqual([
      1_000_000_000, 1_000_000_000, 42,
    ]);
    expect(result.warnings.filter((warning) => warning.code === "count-capped")).toHaveLength(2);
  });
});
