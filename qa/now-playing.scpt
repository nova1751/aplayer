tell application "System Events"
 tell application process "ControlCenter"
  set itemsList to menu bar items of menu bar 1
  set targetButton to missing value
  set fallbackButton to missing value
  repeat with itx in itemsList
   try
    set k to (value of attribute "AXIdentifier" of itx) as text
    if k contains "NowPlaying" then set targetButton to itx
    if k contains "ControlCenter" and k ends with "ControlCenter" then set fallbackButton to itx
   end try
  end repeat
  if targetButton is missing value then set targetButton to fallbackButton
  if targetButton is missing value then return "No matching menu item: " & (description of every menu bar item of menu bar 1)
  click targetButton
  delay 0.4
  set traceText to ""
  try
   set els to entire contents of window 1
   repeat with el in els
    try
     set labelText to description of el as text
     if labelText contains "fixture" or labelText contains "APlayer" then set traceText to traceText & " " & labelText
    end try
    try
     set labelText to value of el as text
     if labelText contains "fixture" or labelText contains "APlayer" then set traceText to traceText & " " & labelText
    end try
   end repeat
  end try
  key code 53
  return "Control Center labels: " & traceText
 end tell
end tell
