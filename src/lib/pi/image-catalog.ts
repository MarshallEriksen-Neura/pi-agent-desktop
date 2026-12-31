"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import { getPort } from "../backend/composition/container";
import type { ExecutionBinding } from "../backend/ports/execution-target";
import { modelConfigurationKey } from "../backend/ports/model-configuration";
import type { ImageCatalog, ImageCatalogAction, ImageProtocol } from "./image-generation";

const emptyCatalog: ImageCatalog = { models: [], protocols: [], issues: [] };

export function useImageCatalog(active: boolean, binding: ExecutionBinding) {
  const key = modelConfigurationKey(binding);
  const [state, setState] = useState({ key: "", catalog: emptyCatalog, loading: false, error: null as string | null });
  const sequence = useRef(0);
  const request = useCallback(async (action: ImageCatalogAction) => {
    const serial = ++sequence.current;
    setState(previous => ({ key, loading: true, error: null,
      catalog: previous.key === key ? previous.catalog : emptyCatalog }));
    try {
      const port = getPort("piConfiguration");
      if (!port.imageCatalog && action.operation !== "catalog") throw Error("unavailable");
      const catalog = port.imageCatalog ? await port.imageCatalog(action, binding) : emptyCatalog;
      if (sequence.current !== serial) throw Error("targetChanged");
      setState({ key, catalog, loading: false, error: null });
    } catch (error) {
      const code = error instanceof Error ? error.message : String(error);
      if (sequence.current === serial) setState(previous => ({ ...previous, loading: false,
        error: action.operation === "catalog" ? code : null }));
      throw Error(code);
    }
  }, [key, binding]);
  const refresh = useCallback(() => { void request({ operation: "catalog" }).catch(() => {}); }, [request]);
  useEffect(() => {
    if (active) refresh();
    return () => { sequence.current++; };
  }, [active, refresh]);
  return {
    catalog: active && state.key === key ? state.catalog : emptyCatalog,
    loading: active && (state.key !== key || state.loading),
    error: active && state.key === key ? state.error : null,
    refresh,
    saveProtocol: (protocol: ImageProtocol, expectedRevision: string | null) =>
      request({ operation: "saveProtocol", protocol, expectedRevision }),
    removeProtocol: (id: string, expectedRevision: string) => request({ operation: "removeProtocol", id, expectedRevision }),
  };
}
