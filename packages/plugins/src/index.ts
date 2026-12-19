import { dingtalkPlugin } from './dingtalk'
import { discordPlugin } from './discord'
import { feishuPlugin } from './feishu'
import { gmailPlugin } from './gmail'
import { moodPlugin } from './mood'
import { slackPlugin } from './slack'
import { telegramPlugin } from './telegram'
import { wecomPlugin } from './wecom'

export { dingtalkPlugin, discordPlugin, feishuPlugin, gmailPlugin, moodPlugin, slackPlugin, telegramPlugin, wecomPlugin }
export { dingtalkKind } from './dingtalk'
export { discordKind } from './discord'
export { feishuKind } from './feishu'
export { gmailKind } from './gmail'
export { slackKind } from './slack'
export { telegramKind } from './telegram'
export { wecomKind } from './wecom'
export {
  MOOD_PLUGIN_ID, hadHeatedTurn, moodView, pinDiary, recordMoodStop, removeDiary, resetMood,
  setMindConfig, setMoodEnabled, setMoodTone, setMoodValues, type ToneId,
} from './mood'

/** The plugins that ship with nuonuo, in the order the settings page lists them. Add a new built-in here only. */
export const BUILT_IN_PLUGINS = [telegramPlugin, gmailPlugin, feishuPlugin, discordPlugin, wecomPlugin, dingtalkPlugin, slackPlugin, moodPlugin]
