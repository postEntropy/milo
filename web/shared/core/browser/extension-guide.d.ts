import { extensionBrowserLabel, extensionStatusLabel, type ExtensionBrowser, type ExtensionLastSeen, type ExtensionStatus } from './extension-protocol.js';
export declare const FIREFOX_XPI_NAME = "milo-browser-bridge.xpi";
export declare const FIREFOX_INSTALL_PATH = "/browser-ext/firefox.xpi";
export type ExtensionGuideStepId = 'install' | 'connect' | 'lend';
export interface ExtensionGuideStep {
    id: ExtensionGuideStepId;
    label: string;
    text: string;
}
export interface ExtensionRelease {
    status?: ExtensionStatus;
    updateVersion?: string;
    installedVersion?: string;
    updateBrowser?: ExtensionBrowser;
    bundledVersion?: string;
    versionError?: string;
}
export declare function extensionRelease(status?: ExtensionStatus, lastSeen?: ExtensionLastSeen | null): ExtensionRelease;
export declare function extensionGuide(web: {
    host: string;
    port: number;
}, status?: ExtensionStatus, lastSeen?: ExtensionLastSeen | null): {
    status?: ExtensionStatus;
    updateVersion?: string;
    installedVersion?: string;
    updateBrowser?: ExtensionBrowser;
    bundledVersion?: string;
    versionError?: string;
    folder: string | null;
    missing: string;
    profileHelp: string;
    accessHelp: string;
    prerequisite: string;
    firefox: string;
    firefoxNote: string;
    firefoxXpiPath?: string | undefined;
    firefoxInstallUrl?: string | undefined;
    chromium: string;
    steps: ({
        id: "install";
        label: string;
        text: string;
    } | {
        id: "connect";
        label: string;
        text: string;
    } | {
        id: "lend";
        label: string;
        text: string;
    })[];
    address: string;
};
export type ExtensionGuide = ReturnType<typeof extensionGuide>;
export { extensionBrowserLabel, extensionStatusLabel, type ExtensionStatus };
