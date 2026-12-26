/* global document */

import { IconContext } from "@phosphor-icons/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import AppShell, { RouteErrorBoundary } from "./app-shell";
import "./console.css";

const root = document.querySelector("#root");
if (root === null) throw new Error("Application root is missing.");

createRoot(root).render(
  <StrictMode>
    <RouteErrorBoundary root>
      <IconContext.Provider value={{ weight: "duotone" }}>
        <AppShell
          pathname={globalThis.location.pathname}
          search={globalThis.location.search}
          inboundNavigationVisible={true}
        />
      </IconContext.Provider>
    </RouteErrorBoundary>
  </StrictMode>,
);
