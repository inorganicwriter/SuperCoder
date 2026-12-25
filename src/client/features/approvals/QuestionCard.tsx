/**
 * 提问卡片。遵循架构设计规范（ask_user_decision）：选项点一下就走；
 * 想自己写，直接在下方输入框回答（见 Composer），不在卡片里再放第二个输入框。
 */

import type { QuestionView } from "../../../shared/session/derive.js";
import { t } from "../../locale/index.js";
import { useStore } from "../../render/SessionProvider.js";
import { ChoiceCard } from "./ChoiceCard.js";
import styles from "./cards.module.css";

export function QuestionCard({ question, primary }: { readonly question: QuestionView; readonly primary: boolean }): JSX.Element {
  const store = useStore();
  return (
    <ChoiceCard
      id={`sc-question-${question.questionId}`}
      title={t("question.title")}
      primary={primary && question.options.length > 0}
      footer={question.options.length > 0 ? t("question.keys") : t("question.typeBelow")}
      choices={question.options.map((option, index) => ({
        key: String.fromCharCode(65 + index),
        label: option,
        pick: () => store.answerQuestion(question.questionId, option),
      }))}
    >
      <div className={styles.question}>{question.question}</div>
    </ChoiceCard>
  );
}
