repo: trustheader/trustheader
branch: main
path: src/client

## Last sync

date: 2026-08-31T11:32:03Z

### Updated in this project

- Redesigned the TrustHeader operator console on m7kni Design System v2: ten archetype screens, light and dark, plus two narrow shell variants.
- Derived the ECharts categorical palette from the petrol accent by OKLCH hue rotation and recorded the hexes and contrast measurements.
- Mapped every lucide icon in use onto a Phosphor equivalent, splitting the nine destinations that shared three icons.
- Regrouped the sidebar from seven groups to five without renaming or removing a destination.

## Screen map

| Project screen | Built from |
| --- | --- |
| Console Shell.dc.html | src/client/app-shell.jsx, src/client/styles.css, src/client/theme-preference.js, src/client/routes.js |
| Overview.dc.html | src/client/overview.jsx, src/features/overview/overview.jsx, src/client/compliance-trend.jsx, src/client/chart.jsx, src/client/domain-reporters.jsx |
| Domain List.dc.html | src/client/domain-management.jsx, src/client/styles.css |
| Domain Detail.dc.html | src/client/domain-management.jsx, src/client/domain-sections.js, src/client/domain-dkim-keys.jsx, src/client/domain-hosted-spf.jsx, src/client/domain-bimi.jsx, src/client/domain-journey.jsx, src/client/domain-managed-records.jsx |
| Report Explorer.dc.html | src/client/report-surface.jsx, src/client/reports.jsx, src/client/surface-shared.jsx |
| Assessment Posture.dc.html | src/client/assessment-surface.jsx, src/features/assessments/assessment-surface.jsx |
| Incident View.dc.html | src/client/incidents.jsx |
| Record Editor.dc.html | src/client/domain-tls-policy.jsx, src/client/domain-managed-records.jsx, src/client/domain-management.jsx |
| Sign In.dc.html | src/client/app-shell.jsx (DemoModeBanner, loadInstanceStatus), README.md |
| implementation-spec.md | src/client/design-system.jsx, src/client/chart.jsx, src/client/main.jsx, src/client/app-shell.jsx, all lucide imports across src/ |
| screen-map.md | every .jsx under src/client/ |
