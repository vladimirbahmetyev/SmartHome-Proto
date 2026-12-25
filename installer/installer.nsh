; Ставим только для текущего пользователя: права администратора не нужны.
!macro customInstallMode
  StrCpy $isForceCurrentInstall "1"
!macroend

!macro customUnInstall
  ; При обновлении старая версия тоже удаляется: автозапуск и настройки должны сохраниться.
  ${ifNot} ${isUpdated}
    ; Помощник для подсветки памяти лежит в Program Files: Windows спросит разрешение, чтобы его убрать.
    ${if} ${FileExists} "$PROGRAMFILES64\SmartHome Ambilight Memory\asus-light.exe"
      ExecWait '"$INSTDIR\resources\app.asar.unpacked\build\Release\asus-light.exe" ram-remove'
    ${endIf}
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Run" "SmartHome Ambilight"
    DeleteRegValue HKCU "Software\Microsoft\Windows\CurrentVersion\Explorer\StartupApproved\Run" "SmartHome Ambilight"
    MessageBox MB_YESNO|MB_ICONQUESTION|MB_DEFBUTTON2 "Удалить также настройки и ключи ламп?" /SD IDNO IDNO keepData
      RMDir /r "$APPDATA\SmartHome Ambilight"
    keepData:
  ${endIf}
!macroend
