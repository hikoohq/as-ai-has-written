import { Fragment, useEffect, useRef, useState } from "react";
import {
  Button,
  Field,
  PopoverPortal,
  dialogStack,
  focusFormField,
  formatVortexError,
  useAnchoredPopover,
  usePaperToast,
  useUiLocale,
} from "@hikoo-core/ai-weaver-ui/react";
import { t } from "./i18n.js";
import { Icon } from "./types.js";

export interface SidebarMenuAction {
  id: string;
  label: string;
  icon?: string;
  danger?: boolean;
  disabled?: boolean;
  dividerBefore?: boolean;
  onSelect: () => void | Promise<void>;
}

export interface SidebarFloatingMenuProps {
  open: boolean;
  anchorEl: HTMLElement | null;
  ariaLabel: string;
  actions: readonly SidebarMenuAction[];
  onClose: (restoreFocus: boolean) => void;
}

export function SidebarFloatingMenu({
  open,
  anchorEl,
  ariaLabel,
  actions,
  onClose,
}: SidebarFloatingMenuProps) {
  const { anchorRef, popoverRef, place } = useAnchoredPopover<HTMLElement, HTMLDivElement>(
    open,
    (restoreFocus) => {
      onClose(restoreFocus);
      if (restoreFocus && anchorEl?.isConnected) {
        window.requestAnimationFrame(() => anchorEl.focus({ preventScroll: true }));
      }
    },
    { align: "end", offset: 4, matchWidth: false },
  );

  // Assign synchronously so useAnchoredPopover's useLayoutEffect measures immediately.
  anchorRef.current = anchorEl;

  useEffect(() => {
    if (!open || !anchorEl) return;
    place();
    const first = popoverRef.current?.querySelector<HTMLButtonElement>(
      'button[role="menuitem"]:not(:disabled)',
    );
    first?.focus({ preventScroll: true });
  }, [open, anchorEl, place, popoverRef]);

  if (!open || !anchorEl || actions.length === 0) return null;

  const handleKeyDown = (event: React.KeyboardEvent<HTMLDivElement>) => {
    const items = Array.from(
      event.currentTarget.querySelectorAll<HTMLButtonElement>(
        'button[role="menuitem"]:not(:disabled)',
      ),
    );
    if (items.length === 0) return;
    const idx = items.indexOf(document.activeElement as HTMLButtonElement);
    if (event.key === "ArrowDown") {
      event.preventDefault();
      items[(idx + 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      items[(idx - 1 + items.length) % items.length]?.focus({ preventScroll: true });
    } else if (event.key === "Home") {
      event.preventDefault();
      items[0]?.focus({ preventScroll: true });
    } else if (event.key === "End") {
      event.preventDefault();
      items[items.length - 1]?.focus({ preventScroll: true });
    } else if (event.key === "Tab") {
      onClose(false);
    }
  };

  return (
    <PopoverPortal>
      <div
        ref={popoverRef}
        className="wsl-menu"
        role="menu"
        aria-label={ariaLabel}
        onKeyDown={handleKeyDown}
      >
        {actions.map((action, index) => (
          <Fragment key={action.id}>
            {action.dividerBefore && index > 0 && (
              <div className="wsl-menu-sep" role="separator" />
            )}
            <button
              type="button"
              role="menuitem"
              className={`wsl-menu-item${action.danger ? " is-danger" : ""}`}
              disabled={action.disabled}
              onClick={() => {
                if (action.disabled) return;
                onClose(false);
                void action.onSelect();
              }}
            >
              {action.icon && <Icon name={action.icon} />}
              <span className="wsl-menu-item-label">{action.label}</span>
            </button>
          </Fragment>
        ))}
      </div>
    </PopoverPortal>
  );
}

export interface RelayRenameDialogProps {
  open: boolean;
  initialTitle: string;
  title?: string;
  fieldLabel?: string;
  placeholder?: string;
  requiredError?: string;
  onClose: () => void;
  onSubmit: (nextTitle: string) => Promise<void>;
}

export function RelayRenameDialog({
  open,
  initialTitle,
  title: dialogTitle,
  fieldLabel,
  placeholder,
  requiredError,
  onClose,
  onSubmit,
}: RelayRenameDialogProps) {
  useUiLocale();
  const toast = usePaperToast();
  const [title, setTitle] = useState(initialTitle);
  const [submitAttempted, setSubmitAttempted] = useState(false);
  const [saving, setSaving] = useState(false);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const dialogRef = useRef<HTMLDivElement | null>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);
  const initialTitleRef = useRef(initialTitle);
  initialTitleRef.current = initialTitle;

  useEffect(() => {
    if (!open) return;
    const prev = document.activeElement;
    previousFocusRef.current = prev instanceof HTMLElement && prev !== document.body ? prev : null;
    setTitle(initialTitleRef.current);
    setSubmitAttempted(false);
    setSaving(false);
    const id = window.requestAnimationFrame(() => {
      inputRef.current?.focus();
      inputRef.current?.select();
    });
    return () => {
      window.cancelAnimationFrame(id);
      const restore = previousFocusRef.current;
      previousFocusRef.current = null;
      if (restore?.isConnected) {
        window.requestAnimationFrame(() => restore.focus({ preventScroll: true }));
      }
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const unregOverlay = dialogStack.registerOverlay();
    const onKey = (event: KeyboardEvent) => {
      if (event.isComposing || event.keyCode === 229) return;
      if (event.key === "Escape" && !saving) {
        event.preventDefault();
        onClose();
        return;
      }
      if (event.key === "Tab") {
        const root = dialogRef.current;
        if (!root) return;
        const focusables = Array.from(
          root.querySelectorAll<HTMLElement>(
            'input:not(:disabled), button:not(:disabled), [tabindex]:not([tabindex="-1"])',
          ),
        );
        if (focusables.length === 0) {
          event.preventDefault();
          return;
        }
        const first = focusables[0];
        const last = focusables[focusables.length - 1];
        const active = document.activeElement;
        if (event.shiftKey) {
          if (active === first || !root.contains(active)) {
            event.preventDefault();
            last?.focus();
          }
        } else if (active === last || !root.contains(active)) {
          event.preventDefault();
          first?.focus();
        }
      }
    };
    document.addEventListener("keydown", onKey, true);
    return () => {
      unregOverlay();
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, saving, onClose]);

  if (!open) return null;

  const effectiveRequiredErr = requiredError ?? t("written.relay.rename.requiredErr", "请输入接力线程标题。");
  const titleError = (() => {
    const clean = title.trim();
    if (!clean) return submitAttempted ? effectiveRequiredErr : undefined;
    if (Array.from(clean).length > 120) return t("written.relay.rename.tooLongErr", "标题不超过 120 字。");
    return undefined;
  })();

  const handleSubmit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (saving) return;
    setSubmitAttempted(true);
    const clean = title.trim();
    if (!clean) {
      toast.push({ tone: "error", text: effectiveRequiredErr });
      focusFormField("wsl-rename-input");
      return;
    }
    if (Array.from(clean).length > 120) {
      toast.push({ tone: "error", text: t("written.relay.rename.tooLongErr", "标题不超过 120 字。") });
      focusFormField("wsl-rename-input");
      return;
    }
    setSaving(true);
    try {
      await onSubmit(clean);
      onClose();
    } catch (err) {
      toast.push({ tone: "error", text: formatVortexError(err) });
    } finally {
      setSaving(false);
    }
  };

  return (
    <PopoverPortal>
      <div
        className="sp-confirm-backdrop"
        data-state="open"
        role="presentation"
        onMouseDown={(event) => {
          if (event.target === event.currentTarget && !saving) onClose();
        }}
      >
        <div
          ref={dialogRef}
          className="sp-confirm sp-confirm--modal"
          role="dialog"
          aria-modal="true"
          aria-labelledby="wsl-rename-title"
        >
          <h3 id="wsl-rename-title" className="sp-confirm-title">
            {dialogTitle ?? t("written.relay.rename.dialogTitle", "重命名接力线程")}
          </h3>
          <form className="wsl-rename-form" noValidate onSubmit={(e) => void handleSubmit(e)}>
            <Field
              label={fieldLabel ?? t("written.relay.rename.fieldLabel", "线程标题")}
              htmlFor="wsl-rename-input"
              required
              reserveMessageSlot
              error={titleError}
            >
              <input
                ref={inputRef}
                id="wsl-rename-input"
                className="sp-input"
                aria-invalid={titleError ? "true" : undefined}
                value={title}
                maxLength={120}
                placeholder={placeholder ?? t("written.relay.rename.placeholder", "输入新的接力线程标题")}
                onChange={(e) => setTitle(e.target.value)}
              />
            </Field>
            <div className="wsl-rename-actions">
              <Button size="small" disabled={saving} onClick={onClose}>
                {t("written.action.cancel", "取消")}
              </Button>
              <Button size="small" variant="primary" type="submit" busy={saving}>
                {t("written.action.save", "保存")}
              </Button>
            </div>
          </form>
        </div>
      </div>
    </PopoverPortal>
  );
}
