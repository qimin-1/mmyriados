import { useMemo, useEffect } from 'react'
import { useFrame, useThree } from '@react-three/fiber'
import * as T from 'three'
import { Reflector } from 'three/examples/jsm/objects/Reflector.js'
import { TAU, clean, Kit, rng, skyLevel } from './world'

const hash = (x: number, y: number) => {
  let k = Math.imul(x, 374761393) + Math.imul(y, 668265263)
  k = Math.imul(k ^ (k >>> 13), 1274126177)
  return ((k ^ (k >>> 16)) >>> 0) / 4294967295
}
function noise(x: number, y: number, wrap = 32768) {
  let i = Math.floor(x),
    j = Math.floor(y),
    a = x - i,
    b = y - j
  a *= a * (3 - 2 * a)
  b *= b * (3 - 2 * b)
  const p = (s: number, t: number) => hash(s & (wrap - 1), t & (wrap - 1))
  return (p(i, j) * (1 - a) + p(i + 1, j) * a) * (1 - b) + (p(i, j + 1) * (1 - a) + p(i + 1, j + 1) * a) * b
}
function makeWaves() {
  const n = 256,
    a = new Uint8Array(n * n * 4)
  const wave = (x: number, y: number) => {
    let k = 0
    for (let i = 4; i <= 128; i *= 2) k += noise((x * i) / n, (y * i) / n, i) * Math.pow(4 / i, 0.77)
    return k
  }
  for (let x = 0; x < n; x++)
    for (let y = 0; y < n; y++) {
      const j = (x + y * n) * 4
      a[j] = Math.max(0, Math.min(255, 128 + 1150 * (wave(x + 1, y) - wave(x - 1, y))))
      a[j + 1] = Math.max(0, Math.min(255, 128 + 1150 * (wave(x, y + 1) - wave(x, y - 1))))
      a[j + 2] = noise(x * 0.03125, y * 0.03125, 8) * 255
      a[j + 3] = 255
    }
  const tex = new T.DataTexture(a, n, n)
  tex.wrapS = tex.wrapT = T.RepeatWrapping
  tex.magFilter = T.LinearFilter
  tex.minFilter = T.LinearMipMapLinearFilter
  tex.generateMipmaps = true
  tex.needsUpdate = true
  return tex
}
const waves = makeWaves()
const skyVertex = `varying vec3 vSky;
 void main(){vSky=position;vec4 p=projectionMatrix*vec4(mat3(viewMatrix)*position,1.0);gl_Position=p.xyww;}`
const skyFragment = `uniform float uNight; uniform float uCloud; uniform sampler2D uWaves;
 varying vec3 vSky;
 void main(){
 vec3 dir=normalize(vSky);
 float dy=max(0.,dir.y);
 vec2 p=dir.xz/(dy+.11)*.119;
 float n=texture2D(uWaves,p).b*.52 + texture2D(uWaves,p*2.17).b*.27+texture2D(uWaves,p*5.).b*.135+texture2D(uWaves,p*13.).b*.068;
 float vapour=smoothstep(.451-uCloud*.18,.605,n)*smoothstep(.013,.09,dy);
 vec3 mid=mix(vec3(.87,.955,1.),vec3(.11,.40,.84),1.-exp(-dy*7.5));
 vec3 day=mix(mid,vec3(.998,.994,1.),vapour);
 vec3 sun=normalize(vec3(-.67,.31,-.59)); float s=clamp(dot(sun,dir),0.,1.);
 day+=vec3(1.,.83,.57)*(pow(s,24.)*.34+pow(s,800.)+pow(s,3400.)*3.);
 day=mix(day,vec3(.56,.7,.8),uCloud*.54);
 vec3 midnight=mix(vec3(.32,.34,.55),vec3(.009,.042,.146),1.-exp(-dy*7.8)) + vec3(.09,.09,.18)*vapour;
 float star=step(.9978,fract(sin(dot(floor(p*950.),vec2(41.08,6.17)))*8271.38));
 midnight+=.52*star*smoothstep(.03,.33,dy)+vec3(.88,.94,1.)*pow(s,3500.);
 gl_FragColor=vec4(mix(day,midnight,uNight),1.);
 #include <colorspace_fragment>
 }`
const waterShader = {
  name: 'Lagoon surface',
  uniforms: {
    time: { value: 0 },
    color: { value: null },
    textureMatrix: { value: null },
    tDiffuse: { value: null },
    ripples: { value: null },
    night: { value: 0 },
    wind: { value: 0.3 },
  },
  vertexShader: `uniform mat4 textureMatrix; varying vec4 uvR; varying vec3 point;
 void main(){point=(modelMatrix*vec4(position,1.)).xyz;uvR=textureMatrix*vec4(position,1.);gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
  fragmentShader: `uniform sampler2D tDiffuse;uniform sampler2D ripples;
 uniform float time,night,wind;varying vec4 uvR; varying vec3 point;
 void main(){
 vec3 eye=cameraPosition-point;float dist=length(eye);eye/=dist;
 vec2 plane=point.xz,shift=vec2(.028,.011)*time*(.6+wind);
 vec3 a=texture2D(ripples,plane*vec2(.049,.13)+shift).rgb;
 vec3 b=texture2D(ripples,plane*vec2(.17,.21)-shift.yx).rgb;
 vec2 rip=(a.xy*.68+b.yx*.32-.5)*(.6+wind);
 vec2 uv=uvR.xy/uvR.w+vec2(.019,.044)*rip;
 vec3 reflected=texture2D(tDiffuse,clamp(uv,.002,.998)).rgb;
 float shallows=texture2D(ripples,plane*.006).b;
 float chop=.11*pow(.01+a.z*b.z,2.);
 vec3 body=mix(vec3(.009,.177,.24),vec3(.036,.55,.52),shallows);
 body=mix(body,vec3(.009,.079,.147),night);
 vec3 normal=normalize(vec3(rip.x*.39,1.,rip.y*.37));
 vec3 h=normalize(eye+normalize(vec3(-.62,.54,-.73)));
 float glitter=pow(max(dot(normal,h),0.),540.);
 float f=.28+pow(1.-max(0.,dot(normal,eye)),3.)*.59;
 vec3 col=mix(body,reflected,f)+glitter*vec3(2.6,2.3,1.9)*(1.-night*.8)+chop*vec3(.22,.9,1.);
 col=mix(col,mix(vec3(.78,.89,.94),vec3(.18,.21,.34),night),smoothstep(68.,255.,dist));
 gl_FragColor=vec4(col,1.);
 #include <colorspace_fragment>
 }`,
}
function createLake(low: boolean) {
  const r = new Reflector(new T.PlaneGeometry(1250, 1250), {
    textureWidth: low ? 400 : 930,
    textureHeight: low ? 256 : 530,
    multisample: 0,
    clipBias: 0.0004,
    shader: waterShader,
  })
  r.rotation.x = -Math.PI / 2
  const fn = r.onBeforeRender
  let last = 0
  const prev = new T.Matrix4(),
    proj = new T.Matrix4()
  r.onBeforeRender = function (...args) {
    const camera = args[2],
      t = performance.now()
    // Reuse the planar reflection while the view is stationary. Geometry and highlights still animate.
    if (
      prev.equals(camera.matrixWorld) &&
      proj.equals(camera.projectionMatrix) &&
      t - last < (low ? 1900 : 870) &&
      !r.forceUpdate
    )
      return
    last = t
    prev.copy(camera.matrixWorld)
    proj.copy(camera.projectionMatrix)
    fn.apply(this, args)
  }
  const u = (r.material as T.ShaderMaterial).uniforms
  u.ripples.value = waves
  return { r, u }
}
// Continuous eroded ridges use the same height field in every direction, including behind the camera.
function alpine() {
  const group = new T.Group(),
    rnd = rng(4388)
  for (let tier = 0; tier < 3; tier++) {
    const n = 560,
      m = 30,
      positions = [],
      indices = [],
      colors = []
    for (let j = 0; j <= m; j++)
      for (let i = 0; i <= n; i++) {
        const a = (i / n) * TAU,
          v = j / m,
          x = Math.cos(a),
          z = Math.sin(a)
        const r = 101 + tier * 36 + v * 43 + noise(x * 5, z * 5) * 24
        const xx = r * x,
          zz = r * z
        const elevation = noise(3.8 * x + 17 * tier, 3.8 * z)
        let h = 0
        for (let oct = 1; oct <= 16; oct *= 2)
          h += (Math.abs(noise(xx * 0.041 * oct, zz * 0.041 * oct) - 0.52) * 1.44) / Math.pow(oct, 0.76)
        let height = Math.pow(v, 0.69) * (3 + elevation * (10 + tier * 18) + h * (10 + tier * 14)) - 1.1
        height *= 0.34 + 0.132 * Math.cos(a * 9) + 0.085 * Math.cos(a * 6 - 0.56)
        if (j === 0) height = -3
        positions.push(xx, height, zz)
        const light = 0.47 + h * 0.4 + 0.13 * rnd()
        const c = new T.Color(['#337464', '#587581', '#6b839e'][tier]).multiplyScalar(light)
        if (height > 14 && tier === 2) c.lerp(new T.Color('#fff9ed'), Math.min(0.95, (height - 14) * 0.14))
        colors.push(c.r, c.g, c.b)
        const t = j * (n + 1) + i
        if (i && j) indices.push(t - n - 2, t - n - 1, t, t - n - 2, t, t - 1)
      }
    const g = new T.BufferGeometry()
    g.setAttribute('position', new T.Float32BufferAttribute(positions, 3))
    g.setAttribute('color', new T.Float32BufferAttribute(colors, 3))
    g.setIndex(indices)
    g.computeVertexNormals()
    const mat = new T.ShaderMaterial({
      side: T.DoubleSide,
      vertexColors: true,
      uniforms: { night: skyLevel, landPhoto: { value: waves }, layer: { value: tier } },
      vertexShader: `varying vec3 vTone, vP, vN;
 void main(){vTone=color;vP=position;vN=normal;gl_Position=projectionMatrix*modelViewMatrix*vec4(position,1.);}`,
      fragmentShader: `varying vec3 vTone,vP,vN;uniform float layer,night;uniform sampler2D landPhoto;
 void main(){
 vec2 uv=(vP.xz+vec2(.5,-.34)*vP.y)*.1;
 float grain=texture2D(landPhoto,uv*1.2).b*.44+texture2D(landPhoto,uv*.18).b*.56;
 vec3 n=normalize(vN)*sign(vN.y);
 float shade=clamp(.68+dot(n,normalize(vec3(-.9,.8,.32)))*.53,.44,1.51);
 vec3 tint=vTone*(.44+grain*1.42)*shade;
 float mist=clamp(.245+.147*layer+(.38+layer*.01)*exp(-max(vP.y,0.)*.239),.25,.885);
 tint=mix(tint*vec3(.78,1.05,1.15),vec3(.635,.847,.994),mist);
 tint*=1.-.15*exp(-max(0.,vP.y)*1.44);
 tint=mix(tint,tint*vec3(.17,.24,.39),night);
 gl_FragColor=vec4(tint,1.);
 #include <colorspace_fragment>
 }`,
    })
    const mtn = new T.Mesh(g, mat)
    mtn.userData.unique = true
    group.add(mtn)
  }
  return group
}
export function Basin({
  night,
  low,
  weather,
  wind,
  rest,
}: {
  night: boolean
  low: boolean
  weather: string
  wind: number
  rest: boolean
}) {
  const hills = useMemo(alpine, []),
    lake = useMemo(() => createLake(low), [low])
  const sky = useMemo(() => ({ uNight: skyLevel, uCloud: { value: 0 }, uWaves: { value: waves } }), [])
  const gl = useThree((s) => s.gl)
  useEffect(() => () => clean(hills), [hills])
  useEffect(
    () => () => {
      lake.r.geometry.dispose()
      lake.r.dispose()
    },
    [lake],
  )
  const cloud = weather === 'clear' ? 0 : weather === 'cloudy' ? 0.5 : 1
  useEffect(() => {
    skyLevel.value = night ? 1 : 0
    sky.uCloud.value = cloud
    lake.u.night.value = skyLevel.value
    lake.u.wind.value = wind
    lake.r.forceUpdate = true
    gl.shadowMap.needsUpdate = true
  }, [cloud, night, lake, wind])
  useFrame((_, dt) => {
    if (!rest) lake.u.time.value += Math.min(0.1, dt)
  })
  return (
    <>
      <mesh renderOrder={-999} frustumCulled={false}>
        <sphereGeometry args={[425, 44, 26]} />
        <shaderMaterial
          side={T.BackSide}
          depthWrite={false}
          uniforms={sky}
          vertexShader={skyVertex}
          fragmentShader={skyFragment}
        />
      </mesh>
      <primitive object={hills} />
      <primitive object={lake.r} />
    </>
  )
}
