from functools import partial
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from threading import Thread
from pathlib import Path
from urllib.parse import urlparse
import array,json,math,re,shutil,subprocess,sys,tempfile,time,wave
browser,key=sys.argv[1:]
app='Safari' if browser=='safari' else 'Google Chrome'
def wait(fn,seconds):
 end=time.monotonic()+seconds
 while time.monotonic()<end:
  if fn():return True
  time.sleep(.16)
 return False
def run(*args,timeout=10):
 try:
  r=subprocess.run(args,timeout=timeout,capture_output=True,text=True)
  print('system',r.returncode,r.stdout.strip()[:800],r.stderr.strip()[:300],flush=True)
 except subprocess.TimeoutExpired:print('system utility timed out',flush=True)
with tempfile.TemporaryDirectory() as tmp:
 root=Path(tmp);shutil.copy('dist/aplayer.mjs',root);shutil.copy('dist/APlayer.min.css',root)
 with wave.open(str(root/'tone.wav'),'wb') as w:
  w.setparams((1,2,16000,0,'NONE','not compressed'))
  w.writeframes(array.array('h',(int(2000*math.sin(i*.08)) for i in range(16000*40))).tobytes())
 (root/'index.html').write_text('''<title>Media Session acceptance</title><link rel="stylesheet" href="/APlayer.min.css"><div id="widget"></div><button id="go" style="position:fixed;inset:0;width:100%;height:100%;z-index:10">Play the test recording</button><script type="module">
 import APlayer from '/aplayer.mjs';const mode=location.search.slice(1);const calls=[];
 const set=navigator.mediaSession.setActionHandler.bind(navigator.mediaSession);
 navigator.mediaSession.setActionHandler=(a,fn)=>set(a,fn?(d)=>{calls.push(a);fn(d)}:null);
 if(mode==='stream') {const Original=AudioContext;window.AudioContext=class extends Original{createGain(){const g=super.createGain();const connect=g.connect.bind(g);const sink=this.createMediaStreamDestination();const remote=new Audio();window.output=remote;remote.srcObject=sink.stream;remote.play().catch(e=>calls.push(e.name));g.connect=(dst,...args)=>connect(dst===this.destination?sink:dst,...args);return g;}};}
 if(mode==='early' && navigator.audioSession)navigator.audioSession.type='playback';
 const p=new APlayer({container:widget,gapless:mode!=='native',loop:'none',preload:'none',audio:['A','B'].map((s,i)=>({name:'Mac fixture '+s,artist:'APlayer',album:'Continuous',url:'/tone.wav?'+i}))});
 go.onclick=()=>{go.remove();p.play()};
 async function report(){try{const answer=await fetch('/status?'+mode,{method:'POST',body:JSON.stringify({
  mode,title:navigator.mediaSession.metadata?.title,play:navigator.mediaSession.playbackState,paused:p.paused,time:p.audio.currentTime,duration:p.duration,
  ctx:p.albumAudio?.ctx?.state,category:navigator.audioSession?.type,visible:document.visibilityState,calls,running:!document.querySelector('#go')
 })});
 const cmd=await answer.text();
 if(cmd==='resume')p.play();if(cmd==='near')p.seek(p.duration-1.5);if(cmd==='restart')p.skipBack();if(cmd==='destroy'){p.destroy();return}
 }finally{setTimeout(report,200)}}
 report();</script>''')
 class Handler(SimpleHTTPRequestHandler):
  def log_message(self,*args):pass
  def do_GET(self):
   if self.path.startswith('/tone.wav'):
    data=(root/'tone.wav').read_bytes()
    r=re.match(r'bytes=(\d+)-(\d*)',self.headers.get('Range',''))
    start=int(r[1]) if r else 0;end=min(int(r[2]),len(data)-1) if r and r[2] else len(data)-1
    self.send_response(206 if r else 200)
    self.send_header('Accept-Ranges','bytes')
    if r:self.send_header('Content-Range',f'bytes {start}-{end}/{len(data)}')
    self.send_header('Content-Type','audio/wav');self.send_header('Content-Length',str(end+1-start));self.end_headers();self.wfile.write(data[start:end+1]);return
   super().do_GET()
  def do_POST(self):
   mode=urlparse(self.path).query
   statuses[mode]=json.loads(self.rfile.read(int(self.headers['Content-Length'])))
   response=commands.pop(mode,'').encode();self.send_response(200);self.send_header('Content-Length',str(len(response)));self.end_headers();self.wfile.write(response)
 statuses={};commands={};results={}
 server=ThreadingHTTPServer(('127.0.0.1',0),partial(Handler,directory=tmp));Thread(target=server.serve_forever,daemon=True).start()
 for mode in ['native','gapless']:
  url=f'http://127.0.0.1:{server.server_port}/?'+mode
  if browser=='chrome':subprocess.Popen(['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome','--no-first-run','--no-default-browser-check','--disable-search-engine-choice-screen','--user-data-dir='+tmp+'/profile',url],stdout=subprocess.DEVNULL,stderr=subprocess.DEVNULL)
  else:run('open','-a',app,url)
  if not wait(lambda:mode in statuses,20):
   print(mode,'page did not load',flush=True);continue
  for i in range(4):
   run(key,'click',app)
   if wait(lambda:statuses[mode].get('title')=='Mac fixture A',2):break
  print(mode,'start',statuses[mode],flush=True)
  if statuses[mode].get('title')!='Mac fixture A':continue
  run('osascript','qa/now-playing.scpt',timeout=5)
  run('open','-a','Finder');time.sleep(1.4)
  run(key,'16');paused=wait(lambda:statuses[mode]['paused'] and statuses[mode]['play']=='paused',4)
  print(mode,'after system pause',paused,statuses[mode],flush=True)
  run(key,'16');resumed=wait(lambda:not statuses[mode]['paused'] and statuses[mode]['play']=='playing',4)
  run(key,'17');skipped=wait(lambda:statuses[mode].get('title')=='Mac fixture B',5)
  print(mode,'after system next',skipped,statuses[mode],flush=True)
  if skipped:
   run('osascript','qa/now-playing.scpt',timeout=5)
   run('open','-a','Finder');time.sleep(.5)
   run(key,'18');previous=wait(lambda:statuses[mode].get('title')=='Mac fixture A',4)
  else:previous=False
  if statuses[mode].get('title')=='Mac fixture B':commands[mode]='restart';wait(lambda:statuses[mode].get('title')=='Mac fixture A',3)
  commands[mode]='resume';wait(lambda:statuses[mode]['duration']>0 and statuses[mode]['time']>.25,4)
  commands[mode]='near';boundary=wait(lambda:statuses[mode].get('title')=='Mac fixture B',8)
  print(mode,'natural boundary',boundary,statuses[mode],flush=True)
  results[mode]=[paused,resumed,skipped,previous,boundary]
  commands[mode]='destroy';time.sleep(1.5)
 print('ORDINARY BROWSER RESULTS',browser,results,flush=True)
 assert all(all(results.get(m,[False])) for m in ['gapless','native'])
