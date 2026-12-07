; Polaris NSIS hooks, included by electron-builder (electron-builder.win.yml -> nsis.include).
; The installer is per-machine (Program Files, one UAC prompt), so these run elevated.

; W4 slot: the SYSTEM service (lock screen, sign-in, UAC) registers and starts here, and is stopped and removed
; on uninstall before the files go. Empty until that service exists.
!macro PolarisServiceInstall
!macroend
!macro PolarisServiceUninstall
!macroend

; Inbound rules follow the program, not ports: the LAN hub falls back from TCP 9446 to 9448-9452, discovery is
; UDP 9447 and WebRTC uses ephemeral UDP ports. Private and domain networks only, never public.
; "delete ... program=" first also drops block rules Windows created when someone dismissed its first-run
; firewall prompt; a block rule would otherwise win over these allow rules.
!macro PolarisFirewallRemove
  nsExec::Exec 'netsh advfirewall firewall delete rule name=all program="$INSTDIR\${APP_EXECUTABLE_FILENAME}"'
  Pop $0
!macroend

!macro customInstall
  !insertmacro PolarisFirewallRemove
  nsExec::Exec 'netsh advfirewall firewall add rule name="Polaris Remote (TCP)" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" protocol=TCP profile=private,domain enable=yes'
  Pop $0
  nsExec::Exec 'netsh advfirewall firewall add rule name="Polaris Remote (UDP)" dir=in action=allow program="$INSTDIR\${APP_EXECUTABLE_FILENAME}" protocol=UDP profile=private,domain enable=yes'
  Pop $0
  !insertmacro PolarisServiceInstall
!macroend

; Device keys, trust and settings in %USERPROFILE%\.easyremote and %APPDATA%\easyremote are kept, so a reinstall
; still knows its paired devices; only the update download cache goes.
!macro customUnInstall
  !insertmacro PolarisServiceUninstall
  !insertmacro PolarisFirewallRemove
  RMDir /r "$PROFILE\.easyremote\updates"
!macroend
