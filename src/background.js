// Stage-1 placeholder: replaced by the real service worker in the next commit.
import { DEFAULT_SETTINGS } from './lib/core.js';

chrome.action.setBadgeText({ text: DEFAULT_SETTINGS.enabled ? 'ON' : '' });
