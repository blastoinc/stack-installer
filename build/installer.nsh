!macro customInstall
  CreateShortCut "$SMPROGRAMS\Blasto Stack command line.lnk" "$SYSDIR\cmd.exe" '/k ""$INSTDIR\resources\bin\blasto-stack.cmd""'
!macroend
!macro customUnInstall
  Delete "$SMPROGRAMS\Blasto Stack command line.lnk"
!macroend
