; The Windows installer (Inno Setup 6), as release.sh's disk image is the Mac's: per user, no admin,
; the app's whole folder (the exe and the core it carries, `core\`) in %LOCALAPPDATA%\Programs\Switch,
; a Start menu entry, an uninstaller, and the WebView2 runtime when it's missing (Microsoft's
; Evergreen bootstrapper). Built by .github/workflows/windows-release.yml:
;
;   ISCC /DAppDir=<the app's folder> /DVersion=0.1.0 /DAppId=ax.switch.desktop [/DScheme=switchboard]
;        /DOut=<folder> [/DSign "/Ssign=pwsh -NoProfile -File <path>\sign.ps1 $f"] windows\switch.iss
;
; AppId is the app's id (SWITCH_APP_ID): the uninstall entry is "<id>_is1", which the app keeps at
; its version after each update (src/platform/instance.rs). A running app is closed to install over
; it (Restart Manager) and to uninstall it. An update swaps the folder whole and carries the
; uninstaller over (src/platform/update_windows.rs).

#ifndef AppName
  #define AppName "Switch"
#endif
#ifndef AppExe
  #define AppExe "Switch.exe"
#endif
#ifndef Out
  #define Out "."
#endif

[Setup]
AppId={#AppId}
AppName={#AppName}
AppVersion={#Version}
AppVerName={#AppName} {#Version}
AppPublisher={#AppName}
AppPublisherURL=https://github.com/zachsents/switch
VersionInfoVersion={#Version}
VersionInfoProductName={#AppName}
VersionInfoDescription={#AppName} Setup
DefaultDirName={localappdata}\Programs\{#AppName}
DisableDirPage=yes
DisableProgramGroupPage=yes
DisableReadyPage=yes
DisableWelcomePage=yes
; One click, as the Mac's drag to Applications: no pages to answer, the progress, then the app opens.
DisableFinishedPage=yes
WizardSmallImageFile=setup\small-55.bmp,setup\small-64.bmp,setup\small-69.bmp,setup\small-83.bmp,setup\small-92.bmp,setup\small-110.bmp,setup\small-119.bmp,setup\small-138.bmp
PrivilegesRequired=lowest
ArchitecturesAllowed=x64compatible
ArchitecturesInstallIn64BitMode=x64compatible
MinVersion=10.0.17763
OutputDir={#Out}
OutputBaseFilename={#AppName}-Setup
SetupIconFile=icon.ico
UninstallDisplayIcon={app}\{#AppExe}
UninstallDisplayName={#AppName}
WizardStyle=modern
Compression=lzma2/max
SolidCompression=yes
CloseApplications=force
RestartApplications=no
#ifdef Sign
; The installer and its uninstaller signed as the app is: ISCC's /Ssign=<command> (sign.ps1).
SignTool=sign
SignedUninstaller=yes
#endif

[Files]
Source: "{#AppDir}\*"; DestDir: "{app}"; Flags: ignoreversion recursesubdirs createallsubdirs
Source: "MicrosoftEdgeWebview2Setup.exe"; DestDir: "{tmp}"; Flags: deleteafterinstall; Check: NeedsWebView2

[Icons]
Name: "{userprograms}\{#AppName}"; Filename: "{app}\{#AppExe}"; AppUserModelID: "{#AppId}"

[Registry]
#ifdef Scheme
Root: HKCU; Subkey: "Software\Classes\{#Scheme}"; ValueType: string; ValueName: ""; ValueData: "URL:{#AppName}"; Flags: uninsdeletekey
Root: HKCU; Subkey: "Software\Classes\{#Scheme}"; ValueType: string; ValueName: "URL Protocol"; ValueData: ""
Root: HKCU; Subkey: "Software\Classes\{#Scheme}\DefaultIcon"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExe}"",0"
Root: HKCU; Subkey: "Software\Classes\{#Scheme}\shell\open\command"; ValueType: string; ValueName: ""; ValueData: """{app}\{#AppExe}"" ""%1"""
#endif
; Launching at login is the app's to set (General settings); uninstalling takes it away.
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Run"; ValueType: none; ValueName: "{#AppId}"; Flags: dontcreatekey uninsdeletevalue
Root: HKCU; Subkey: "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run"; ValueType: none; ValueName: "{#AppId}"; Flags: dontcreatekey uninsdeletevalue
Root: HKCU; Subkey: "Software\Classes\AppUserModelId\{#AppId}"; ValueType: none; Flags: dontcreatekey uninsdeletekey

[Run]
Filename: "{tmp}\MicrosoftEdgeWebview2Setup.exe"; Parameters: "/silent /install"; StatusMsg: "Installing the WebView2 runtime..."; Flags: waituntilterminated; Check: NeedsWebView2
Filename: "{app}\{#AppExe}"; Flags: nowait; Check: not WizardSilent

[UninstallDelete]
; What an update leaves beside the folder, and what it put in that the installer didn't.
Type: filesandordirs; Name: "{app}"
Type: filesandordirs; Name: "{app}.update"
Type: filesandordirs; Name: "{app}.old"

[Code]
const
  WebView2 = '{F3017226-FE2A-4295-8BDF-00C3A9A7E4C5}';

function HasVersion(Root: Integer; Key: String): Boolean;
var
  V: String;
begin
  Result := RegQueryStringValue(Root, Key, 'pv', V) and (V <> '') and (V <> '0.0.0.0');
end;

{ Microsoft's check for the Evergreen runtime: per machine or per user. }
function NeedsWebView2(): Boolean;
begin
  Result := not (HasVersion(HKLM, 'SOFTWARE\WOW6432Node\Microsoft\EdgeUpdate\Clients\' + WebView2)
    or HasVersion(HKLM, 'SOFTWARE\Microsoft\EdgeUpdate\Clients\' + WebView2)
    or HasVersion(HKCU, 'Software\Microsoft\EdgeUpdate\Clients\' + WebView2));
end;

{ The app (and its core under it) stopped before the uninstaller looks for it running: a quiet
  uninstall would otherwise cancel itself at that question. }
function InitializeUninstall(): Boolean;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/f /t /im {#AppExe}', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := True;
end;
