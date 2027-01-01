import type { Auth, Config } from '../config/schema.js';
import { type SearchProviderId } from './types.js';
export type SearchState = {
    kind: 'off';
}
/** Configured in config.yml, but no API key is stored or set in the environment. */
 | {
    kind: 'missing-key';
    provider: SearchProviderId;
    env: string;
} | {
    kind: 'ready';
    provider: SearchProviderId;
};
export declare function searchState(config: Config | null, auth: Auth): SearchState;
