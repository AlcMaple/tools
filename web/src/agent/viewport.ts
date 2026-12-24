import { useLayoutEffect, useState } from 'react'
import { phoneDevice, viewportPlacement } from './model'

export function readViewport(){
  const viewport=window.visualViewport,width=viewport?.width??window.innerWidth,height=viewport?.height??window.innerHeight,top=viewport?.offsetTop??0
  const tabs=document.querySelector<HTMLElement>('.m-tabs'),rect=tabs?.getBoundingClientRect()
  // 平板沿用站内底部导航；浮层避开可见导航，不给主页面额外腾位置。
  const bottomInset=tabs&&rect&&getComputedStyle(tabs).display!=='none'&&rect.bottom>=top+height-2&&rect.top<top+height?Math.max(0,top+height-Math.max(top,rect.top)):0
  return{...viewportPlacement({width,height:height-bottomInset,left:viewport?.offsetLeft??0,top}),phone:phoneDevice(window.matchMedia('(pointer: coarse)').matches,window.screen.width,window.screen.height)}
}
export function useViewport(){
  const [value,setValue]=useState(readViewport)
  useLayoutEffect(()=>{let frame=0;const update=()=>{cancelAnimationFrame(frame);frame=requestAnimationFrame(()=>setValue(readViewport()))};const viewport=window.visualViewport,mq=window.matchMedia('(pointer: coarse)');window.addEventListener('resize',update);viewport?.addEventListener('resize',update);viewport?.addEventListener('scroll',update);mq.addEventListener('change',update);update();return()=>{cancelAnimationFrame(frame);window.removeEventListener('resize',update);viewport?.removeEventListener('resize',update);viewport?.removeEventListener('scroll',update);mq.removeEventListener('change',update)}},[])
  return value
}
