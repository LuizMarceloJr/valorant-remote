; Installer for Valorant Remote, built by `npm run installer` (Inno Setup 6).
; Installs for the current user only (no administrator needed), adds Start menu and desktop
; shortcuts and an entry in "Installed apps" to uninstall. The app updates itself afterwards, so
; this is only for the first install.

#ifndef AppVersion
  #define AppVersion "0.0.0"
#endif

[Setup]
AppId={{B3E0C7A2-5D4F-4E8B-9A61-7C2F0D9E4A15}
AppName=Valorant Remote
AppVersion={#AppVersion}
AppVerName=Valorant Remote {#AppVersion}
AppPublisher=Valorant Remote
DefaultDirName={localappdata}\Programs\Valorant Remote
DisableProgramGroupPage=yes
DisableDirPage=yes
PrivilegesRequired=lowest
OutputDir=..\dist
OutputBaseFilename=ValorantRemote-Setup
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\ValorantRemote.exe
UninstallDisplayName=Valorant Remote
Compression=lzma2/max
SolidCompression=yes
WizardStyle=modern

[Languages]
Name: "pt"; MessagesFile: "compiler:Languages\BrazilianPortuguese.isl"

[Tasks]
Name: "desktopicon"; Description: "{cm:CreateDesktopIcon}"; GroupDescription: "{cm:AdditionalIcons}"

[Files]
Source: "..\dist\ValorantRemote.exe"; DestDir: "{app}"; Flags: ignoreversion

[Icons]
Name: "{autoprograms}\Valorant Remote"; Filename: "{app}\ValorantRemote.exe"
Name: "{autodesktop}\Valorant Remote"; Filename: "{app}\ValorantRemote.exe"; Tasks: desktopicon

[Run]
Filename: "{app}\ValorantRemote.exe"; Description: "{cm:LaunchProgram,Valorant Remote}"; Flags: nowait postinstall skipifsilent

[UninstallRun]
Filename: "{sys}\taskkill.exe"; Parameters: "/IM ValorantRemote.exe /F"; Flags: runhidden; RunOnceId: "StopApp"

[UninstallDelete]
; settings and the pairing code live in %APPDATA%\ValorantRemote and are kept, so reinstalling
; doesn't make the phone pair again
Type: filesandordirs; Name: "{app}"

[Code]
// The app keeps running in the tray, which would lock the exe being replaced: close it first.
function PrepareToInstall(var NeedsRestart: Boolean): String;
var
  Code: Integer;
begin
  Exec(ExpandConstant('{sys}\taskkill.exe'), '/IM ValorantRemote.exe /F', '', SW_HIDE, ewWaitUntilTerminated, Code);
  Result := '';
end;
