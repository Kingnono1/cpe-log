#ifndef AppVersion
  #define AppVersion "1.0.0"
#endif

[Setup]
AppId={{B4E7C291-5A3D-4E8F-9C12-7D6A8F3E21B0}
AppName=CPELog
AppVersion={#AppVersion}
AppPublisher=CPELog
DefaultDirName={autopf}\CPE-Log
DefaultGroupName=CPE-Log
DisableProgramGroupPage=yes
OutputDir=..\..\release\windows
OutputBaseFilename=CPE-Log-{#AppVersion}-Setup
SetupIconFile=..\assets\icon.ico
UninstallDisplayIcon={app}\CPE-Log.exe
Compression=lzma2
SolidCompression=yes
WizardStyle=modern
PrivilegesRequired=admin
ArchitecturesAllowed=x64compatible
MinVersion=10.0
CloseApplications=yes
UsePreviousAppDir=yes

[Files]
Source: "..\dist\CPE-Log\*"; DestDir: "{app}"; Flags: recursesubdirs createallsubdirs ignoreversion

[Icons]
Name: "{autoprograms}\CPELog"; Filename: "{app}\CPE-Log.exe"; WorkingDir: "{app}"
Name: "{autodesktop}\CPELog"; Filename: "{app}\CPE-Log.exe"; WorkingDir: "{app}"

[Run]
Filename: "{app}\CPE-Log.exe"; Description: "启动 CPELog"; Flags: nowait postinstall skipifsilent

[UninstallDelete]
Type: filesandordirs; Name: "{app}\_internal"
Type: files; Name: "{app}\CPE-Log.exe"
