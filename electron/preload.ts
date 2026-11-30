import { contextBridge, ipcRenderer } from 'electron';
import { AppConfigSummary, SelectedMediaFile, SetupStatus } from './services/setup.service';
import { Content } from './DTOs/content';

export interface IAPIs {
    // Setup Service
    SelectDirectory: () => Promise<string>;
    SetGPTToken: (token: string) => Promise<boolean>;
    SetupChecker: () => Promise<SetupStatus>;
    GetConfig: () => Promise<AppConfigSummary>;
    SelectMediaFile: () => Promise<SelectedMediaFile | null>;

    // Web Installation Service
    GetContent: (url: string) => Promise<Content>;
}

const APIs: IAPIs = {
    // Setup Service
    SelectDirectory: () => ipcRenderer.invoke('selectVideosDirectory'),
    SetGPTToken: (token: string) => ipcRenderer.invoke('setGPTToken', token),
    SetupChecker: () => ipcRenderer.invoke('setupChecker'),
    GetConfig: () => ipcRenderer.invoke('getConfig'),
    SelectMediaFile: () => ipcRenderer.invoke('selectMediaFile'),

    // Web Installation Service
    GetContent: (url: string) => ipcRenderer.invoke('getContent', url)
};

contextBridge.exposeInMainWorld('API', APIs)

//Prevent Back & Next Page Buttons From Mouse
window.addEventListener("mouseup", (e) => {
    if (e.button === 3 || e.button === 4)
        e.preventDefault();
});