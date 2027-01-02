export type NotificationKind = 'result_ready' | 'live_test' | 'doubt_answered' | 'announcement' | 'plan_expiring' | 'study_plan_ready' | 'study_time' | 'daily_quiz' | 'morning_nudge' | 'broadcast' | 'live_new' | 'test_new' | 'ticket_reply' | 'referral_reward';

interface Template {
  titleEn: string;
  titleHi: string;
  bodyEn: string;
  bodyHi: string;
  /** Reminders count against the student's daily nudge cap; answers to their own actions do not. */
  nudge: boolean;
}

/** Built-in wording. An admin can override any of these by creating a NotificationTemplate with the same key. */
export const DEFAULT_TEMPLATES: Record<NotificationKind, Template> = {
  result_ready: { nudge: false, titleEn: 'Your result is ready', titleHi: 'आपका परिणाम तैयार है', bodyEn: '{{title}}: see your score, rank and solutions.', bodyHi: '{{title}}: अपना स्कोर, रैंक और हल देखें।' },
  live_test: { nudge: true, titleEn: 'Live test starting soon', titleHi: 'लाइव टेस्ट जल्द शुरू होगा', bodyEn: '{{title}} starts at {{time}}. Be ready a few minutes early.', bodyHi: '{{title}} {{time}} पर शुरू होगा। कुछ मिनट पहले तैयार रहें।' },
  doubt_answered: { nudge: false, titleEn: 'Your doubt has been answered', titleHi: 'आपके संदेह का उत्तर आ गया है', bodyEn: 'A teacher replied to your doubt. Open it to read the answer.', bodyHi: 'शिक्षक ने आपके संदेह का उत्तर दिया है। पढ़ने के लिए खोलें।' },
  announcement: { nudge: true, titleEn: '{{titleEn}}', titleHi: '{{titleHi}}', bodyEn: '{{bodyEn}}', bodyHi: '{{bodyHi}}' },
  plan_expiring: { nudge: true, titleEn: 'Your plan ends soon', titleHi: 'आपका प्लान जल्द समाप्त होगा', bodyEn: 'Your {{plan}} plan ends on {{date}}. Renew to keep access to paid tests and notes.', bodyHi: 'आपका {{plan}} प्लान {{date}} को समाप्त होगा। पेड टेस्ट और नोट्स की पहुँच बनाए रखने के लिए नवीनीकरण करें।' },
  study_plan_ready: { nudge: false, titleEn: 'Your study plan is ready', titleHi: 'आपकी अध्ययन योजना तैयार है', bodyEn: 'Your mentor has sent your plan up to {{date}}. Open Planner to see it.', bodyHi: 'आपके मेंटर ने {{date}} तक की योजना भेजी है। देखने के लिए प्लानर खोलें।' },
  study_time: { nudge: false, titleEn: 'Time to study! 📚', titleHi: 'पढ़ने का समय! 📚', bodyEn: '{{time}} · {{title}} ({{minutes}} min). Open your study plan.', bodyHi: '{{time}} · {{title}} ({{minutes}} मिनट)। अपना अध्ययन प्लान खोलें।' },
  daily_quiz: { nudge: false, titleEn: "Today's Daily Quiz is live 🎯", titleHi: 'आज की डेली क्विज़ आ गई है 🎯', bodyEn: 'A fresh 10-question quiz is waiting. Premium members can attempt it now.', bodyHi: 'नई क्विज़ आपका इंतज़ार कर रही है। प्रीमियम सदस्य अभी हल कर सकते हैं।' },
  live_new: { nudge: false, titleEn: '🔴 Live test: {{title}}', titleHi: '🔴 लाइव टेस्ट: {{title}}', bodyEn: 'Starts {{when}}. One attempt only. Be on time. Leaderboard opens the next day.', bodyHi: '{{when}} को शुरू होगा। केवल एक प्रयास। समय पर रहें। लीडरबोर्ड अगले दिन खुलेगा।' },
  test_new: { nudge: false, titleEn: '🆕 New test: {{title}}', titleHi: '🆕 नया टेस्ट: {{title}}', bodyEn: 'A new test is ready for you. Tap to see it and start.', bodyHi: 'आपके लिए एक नया टेस्ट तैयार है। देखने और शुरू करने के लिए टैप करें।' },
  ticket_reply: { nudge: false, titleEn: 'Support replied to your request', titleHi: 'सपोर्ट ने आपके अनुरोध का जवाब दिया', bodyEn: '{{subject}}: tap to read the answer.', bodyHi: '{{subject}}: जवाब पढ़ने के लिए टैप करें।' },
  referral_reward: { nudge: false, titleEn: '🎁 {{days}} free days added!', titleHi: '🎁 {{days}} दिन मुफ़्त जुड़ गए!', bodyEn: 'Your friend {{name}} joined with your code. Enjoy free Premium.', bodyHi: 'आपके दोस्त {{name}} आपके कोड से जुड़े। मुफ़्त प्रीमियम का आनंद लें।' },
  broadcast: { nudge: false, titleEn: '{{titleEn}}', titleHi: '{{titleHi}}', bodyEn: '{{bodyEn}}', bodyHi: '{{bodyHi}}' },
  morning_nudge: { nudge: false, titleEn: '{{titleEn}}', titleHi: '{{titleHi}}', bodyEn: '{{bodyEn}}', bodyHi: '{{bodyHi}}' },
};

const PLACEHOLDER = /\{\{(\w+)\}\}/g;

/** Plain-text substitution only: values are never interpreted as markup, and unknown placeholders become empty. */
export function render(text: string, vars: Record<string, string | number>): string {
  return text.replace(PLACEHOLDER, (_, k: string) => String(vars[k] ?? '')).slice(0, 500);
}
