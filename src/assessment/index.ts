import bimiCertificate from "./checks/bimi/certificate";
import bimiRecordLogo from "./checks/bimi/record";
import dmarcOrganisationalDomain from "./checks/dmarc/discovery";
import dkimObservedSelectors from "./checks/dkim/observed";
import dkimSelectorCatalogue from "./checks/dkim/selector-sweep";
import dmarcExternalDestination from "./checks/dmarc/external-destinations";
import dmarcPolicy from "./checks/dmarc/record";
import dnssecAlgorithm from "./checks/dnssec/algorithm";
import dnssecChainBroken from "./checks/dnssec/chain-broken";
import dnssecRecords from "./checks/dnssec/records";
import {
  default as hygieneBlocklist,
  isBlocklistCheckConfigured,
} from "./checks/blocklist/assessment";
import hygieneBulkSender from "./checks/hygiene/bulk-sender";
import mxHygiene from "./checks/mx/hygiene";
import mxNull from "./checks/mx/null";
import mtaSts from "./checks/mtasts/assessment";
import spfAddressSpace from "./checks/spf/address-space";
import spfLookupCount from "./checks/spf/lookup-count";
import spfRecord from "./checks/spf/record";
import spfPolicyStrength from "./checks/spf/secondary-limits";
import tlsDane from "./checks/tls/dane";
import tlsReporting from "./checks/tlsrpt/record";
import { createCheckRegistry } from "./registry";

const requiredChecks = {
  "./checks/bimi/certificate": { default: bimiCertificate },
  "./checks/bimi/record": { default: bimiRecordLogo },
  "./checks/dmarc/discovery": { default: dmarcOrganisationalDomain },
  "./checks/dkim/observed": { default: dkimObservedSelectors },
  "./checks/dkim/selector-sweep": { default: dkimSelectorCatalogue },
  "./checks/dmarc/external-destinations": {
    default: dmarcExternalDestination,
  },
  "./checks/dmarc/record": { default: dmarcPolicy },
  "./checks/dnssec/algorithm": { default: dnssecAlgorithm },
  "./checks/dnssec/chain-broken": { default: dnssecChainBroken },
  "./checks/dnssec/records": { default: dnssecRecords },
  "./checks/hygiene/bulk-sender": { default: hygieneBulkSender },
  "./checks/mx/hygiene": { default: mxHygiene },
  "./checks/mx/null": { default: mxNull },
  "./checks/mtasts/assessment": { default: mtaSts },
  "./checks/spf/address-space": { default: spfAddressSpace },
  "./checks/spf/lookup-count": { default: spfLookupCount },
  "./checks/spf/record": { default: spfRecord },
  "./checks/spf/secondary-limits": { default: spfPolicyStrength },
  "./checks/tls/dane": { default: tlsDane },
  "./checks/tlsrpt/record": { default: tlsReporting },
} as const;

export function createAssessmentRegistry(configuration?: {
  readonly blocklistEnabled?: boolean;
  readonly hasBlocklistKeyBinding?: boolean;
}) {
  const optionalChecks = isBlocklistCheckConfigured({
    enabled: configuration?.blocklistEnabled,
    hasKeyBinding: configuration?.hasBlocklistKeyBinding === true,
  })
    ? { "./checks/blocklist/assessment": { default: hygieneBlocklist } }
    : {};
  return createCheckRegistry({
    ...optionalChecks,
    ...requiredChecks,
  });
}

export const assessmentRegistry = createAssessmentRegistry();

export default assessmentRegistry;
