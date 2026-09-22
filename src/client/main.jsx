/* global document */

import { StrictMode } from "react";
import { createRoot } from "react-dom/client";

import "@fontsource-variable/hanken-grotesk";
import "@fontsource-variable/jetbrains-mono";

import AppShell from "./app-shell";
import "./console.css";

const root = document.querySelector("#root");
if (root === null) throw new Error("Application root is missing.");

createRoot(root).render(
  <StrictMode>
    <AppShell
      pathname={globalThis.location.pathname}
      search={globalThis.location.search}
      inboundNavigationVisible={true}
    />
  </StrictMode>,
);
