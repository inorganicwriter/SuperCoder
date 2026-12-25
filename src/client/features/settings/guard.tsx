/**
 * 设置页的离开保护：表单里有没保存的更改时，返回、换分区、关窗口都先问一句。
 *
 * 表单用 `useUnsaved` 报告自己脏不脏，要离开的地方用 `useLeave` 包住动作；
 * 真正的询问由 SettingsModal 统一画，免得每个表单各写一套。
 */

import { createContext, useContext, useEffect, useId } from "react";

export interface SettingsGuard {
  readonly setDirty: (key: string, dirty: boolean) => void;
  /** Esc 在子页里是"返回上一层"，不是关掉整个设置。 */
  readonly setBack: (back: (() => void) | null) => void;
  readonly leave: (action: () => void) => void;
}

const NONE: SettingsGuard = { setDirty: () => undefined, setBack: () => undefined, leave: (action) => action() };

export const SettingsGuardContext = createContext<SettingsGuard>(NONE);

export function useUnsaved(dirty: boolean): void {
  const { setDirty } = useContext(SettingsGuardContext);
  const key = useId();
  useEffect(() => {
    setDirty(key, dirty);
    return () => setDirty(key, false);
  }, [dirty, key, setDirty]);
}

export function useLeave(): SettingsGuard["leave"] {
  return useContext(SettingsGuardContext).leave;
}

export function useBack(back: () => void): void {
  const { setBack } = useContext(SettingsGuardContext);
  useEffect(() => {
    setBack(back);
    return () => setBack(null);
  }, [back, setBack]);
}
