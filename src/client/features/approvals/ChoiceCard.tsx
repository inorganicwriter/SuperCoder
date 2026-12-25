/**
 * 审批与提问共用的卡片：选项各占一行，左侧是按键。
 *
 * 出现时如果用户手头没在打字，焦点会落到卡片上，直接按键就能选；
 * 焦点给卡片而不是某个按钮，所以惯性按下的回车不会替用户做决定。
 */

import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { COMPOSER_INPUT_ID } from "../composer/input-id.js";
import styles from "./cards.module.css";

export interface Choice {
  readonly key: string;
  readonly label: string;
  readonly hint?: string;
  /** 返回 false 表示没提交成功，卡片恢复可点。 */
  readonly pick: () => Promise<boolean>;
}

/** 卡片刚出现的这段时间不收按键，免得正在打的字被当成选择。 */
const ARM_MS = 400;

function composerInput(): HTMLTextAreaElement | null {
  const element = document.getElementById(COMPOSER_INPUT_ID);
  return element instanceof HTMLTextAreaElement ? element : null;
}

export function ChoiceCard({
  id,
  title,
  children,
  choices,
  footer,
  primary,
}: {
  readonly id: string;
  readonly title: string;
  readonly children?: ReactNode;
  readonly choices: readonly Choice[];
  readonly footer: string;
  /** 同时有几张卡片时，只有第一张接管键盘。 */
  readonly primary: boolean;
}): JSX.Element {
  const card = useRef<HTMLDivElement>(null);
  const armedAt = useRef(0);
  const [sent, setSent] = useState(false);

  useEffect(() => {
    if (!primary) return;
    armedAt.current = Date.now() + ARM_MS;
    const active = document.activeElement;
    const input = composerInput();
    if (active === null || active === document.body || (active === input && input?.value === "")) {
      card.current?.focus({ preventScroll: true });
    }
  }, [primary]);

  // 处理完卡片消失，焦点还给输入框，不让键盘用户掉到页面开头。
  useLayoutEffect(() => {
    const element = card.current;
    return () => {
      if (element?.contains(document.activeElement) === true) composerInput()?.focus({ preventScroll: true });
    };
  }, []);

  const pick = (choice: Choice): void => {
    if (sent) return;
    setSent(true);
    void choice.pick().then((done) => {
      if (!done) setSent(false);
    });
  };

  return (
    <div
      ref={card}
      id={id}
      className={styles.card}
      role="group"
      aria-label={title}
      tabIndex={-1}
      onKeyDown={(event) => {
        if (event.ctrlKey || event.metaKey || event.altKey || event.repeat || Date.now() < armedAt.current) return;
        const choice = choices.find((item) => item.key.toLowerCase() === event.key.toLowerCase());
        if (choice === undefined) return;
        event.preventDefault();
        pick(choice);
      }}
    >
      <div className={styles.cardTitle}>{title}</div>
      {children}
      {choices.length === 0 ? null : (
        <div className={styles.options}>
          {choices.map((choice) => (
            <button key={choice.key} type="button" className={styles.option} disabled={sent} onClick={() => pick(choice)}>
              <span className={styles.optionKey} aria-hidden="true">{choice.key}</span>
              <span className={styles.optionText}>
                {choice.label}
                {choice.hint === undefined ? null : <span className={styles.optionHint}>{choice.hint}</span>}
              </span>
            </button>
          ))}
        </div>
      )}
      <p className={styles.footer}>{footer}</p>
    </div>
  );
}
