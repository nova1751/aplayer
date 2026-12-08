from functools import partial
from http.server import SimpleHTTPRequestHandler,ThreadingHTTPServer
from pathlib import Path
from threading import Thread
import array,json,math,shutil,subprocess,sys, tempfile,time,urllib.request,urllib.error,wave
browser,media_key=sys.argv[1:]
def request(method,path,body=None):
 req=urllib.request.Request('http://127.0.0.1:49152'+path,method=method,data=json.dumps(body).encode() if body is not None else None,headers={'Content-Type':'application/json'})
 try:
  with urllib.request.urlopen(req,timeout=30) as result:return json.load(result)['value']
 except urllib.error.HTTPError as error:raise RuntimeError(error.read().decode()[:1500])
def until(fn,seconds=12):
 end=time.monotonic()+seconds
 while time.monotonic()<end:
  if fn():return
  time.sleep(.2)
 raise AssertionError('Timed out waiting for '+str(fn))
with tempfile.TemporaryDirectory() as tmp:
 root=Path(tmp)
 for name in ['aplayer.mjs','APlayer.min.css']:shutil.copy(Path('dist')/name,root/name)
 with wave.open(str(root/'tone.wav'),'wb') as w:
  w.setparams((1,2,16000,0,'NONE','not compressed'))
  w.writeframes(array.array('h',(int(2000*math.sin(i*.08)) for i in range(16000*20))).tobytes())
 (root/'index.html').write_text('''<link rel="stylesheet" href="/APlayer.min.css"><div id="player"></div><script type="module">
 import APlayer from '/aplayer.mjs';
 const gapless=location.search==="?gapless";
 window.p=new APlayer({container:document.querySelector('#player'),gapless,loop:'none',preload:'none',audio:['A','B'].map((s,i)=>({name:'Mac fixture '+s,artist:'APlayer',album:'Continuous',url:'/tone.wav?'+i}))});
 </script>''')
 server=ThreadingHTTPServer(('127.0.0.1',0),partial(SimpleHTTPRequestHandler,directory=tmp))
 Thread(target=server.serve_forever,daemon=True).start()
 driver=subprocess.Popen(['safaridriver','-p','49152'] if browser=='safari' else ['chromedriver','--port=49152'])
 session=None
 try:
  for i in range(40):
   try:request('GET','/status');break
   except OSError:time.sleep(.25)
  caps={'browserName':browser}
  if browser=='chrome':caps['goog:chromeOptions']={'args':['--no-first-run']}
  info=request('POST','/session',{'capabilities':{'alwaysMatch':caps}})
  session='/session/'+info['sessionId'];print('Browser',info['capabilities']['browserName'],info['capabilities']['browserVersion'],flush=True)
  def js(code):return request('POST',session+'/execute/sync',{'script':code,'args':[]})
  system_results=[]
  for mode in ['gapless','native']:
   request('POST',session+'/url',{'url':f'http://127.0.0.1:{server.server_port}/?'+mode})
   until(lambda:js('return !!window.p'))
   button=request('POST', session+'/element',{'using':'css selector','value':'.aplayer-pic'})
   request('POST',session+'/element/'+next(iter(button.values()))+'/click',{})
   until(lambda:js("return navigator.mediaSession.metadata?.title==='Mac fixture A' && navigator.mediaSession.playbackState==='playing' && p.audio.currentTime>0.3"))
   print(mode,'real MediaSession metadata, audio category and progress:',js("return [navigator.mediaSession.metadata.title,navigator.mediaSession.metadata.artist,navigator.mediaSession.metadata.album,navigator.audioSession?.type ?? null,p.audio.currentTime]"),flush=True)
   subprocess.run(['open','-a','Finder'],check=True);time.sleep(.6)
   subprocess.run([media_key,'16'],check=True)
   time.sleep(.75); paused=js("return p.paused && navigator.mediaSession.playbackState==='paused'")
   print(mode,'background media key paused:',paused,flush=True)
   if paused:
    subprocess.run([media_key,'16'],check=True);until(lambda:js("return !p.paused && navigator.mediaSession.playbackState==='playing'"))
   subprocess.run([media_key,'17'],check=True)
   time.sleep(.75);skipped=js("return navigator.mediaSession.metadata?.title==='Mac fixture B'")
   print(mode,'background media key skipped:',skipped,flush=True)
   system_results.append([mode,paused,skipped])
   if skipped:js('p.skipBack()')
   js('p.seek(18.3);p.play()')
   until(lambda:js("return navigator.mediaSession.metadata?.title==='Mac fixture B' && navigator.mediaSession.playbackState==='playing'"))
   js('p.pause();p.seek(5)')
   until(lambda:js("return navigator.mediaSession.playbackState==='paused' && Math.abs(p.audio.currentTime-5)<0.1"))
   js('p.destroy()')
   assert js("return navigator.mediaSession.metadata === null && navigator.mediaSession.playbackState==='none'")
   print(mode,'browser session passed',flush=True)
  print('Native media-key results',system_results,flush=True)
  assert all(paused and skipped for mode,paused,skipped in system_results),'OS media keys were not delivered to all modes'
 finally:
  if session:request('DELETE',session)
  driver.terminate();server.shutdown()
