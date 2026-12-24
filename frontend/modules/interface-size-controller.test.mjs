import test from 'node:test';
import assert from 'node:assert/strict';
import { isSizeControlVisible, revealSizeControl, isSettingsLauncherVisible } from './interface-size-controller.mjs';

function fixture({ x=24, y=160, width=180, height=44, viewportWidth=390, viewportHeight=600, animation=0, drawerWidth=390, scroll=0 } = {}) {
    const doc={documentElement:{clientWidth:viewportWidth,clientHeight:viewportHeight},defaultView:{getComputedStyle:node=>node.style}};
    const rect=(left,top,width,height)=>({left,top,width,height,right:left+width,bottom:top+height});
    const panel={ownerDocument:doc,classList:{contains:key=>key==='open'},style:{display:'flex',visibility:'visible',overflowX:'visible',overflowY:'visible'},getBoundingClientRect:()=>rect(viewportWidth-drawerWidth+animation,0,drawerWidth,viewportHeight)};
    const content={parentElement:panel,style:{display:'flex',visibility:'visible',overflowX:'auto',overflowY:'auto'},clientLeft:0,clientTop:0,clientWidth:drawerWidth,clientHeight:viewportHeight-60,scrollTop:scroll,getBoundingClientRect:()=>rect(viewportWidth-drawerWidth+animation,60,drawerWidth,viewportHeight-60)};
    panel.querySelector=()=>content;
    const control={parentElement:content,getClientRects:()=>[{}],getBoundingClientRect:()=>rect(viewportWidth-drawerWidth+x+animation,y-content.scrollTop,width,height)};
    return {panel,content,control};
}

test('visibility depends on actual geometry, not a numerical font size ceiling',()=>{
    for (const width of [180,360]) {
        const {panel,control}=fixture({width});
        assert.equal(isSizeControlVisible(panel,control),true);
    }
    const {panel,control}=fixture({width:400});
    assert.equal(isSizeControlVisible(panel,control),false);
});

test('opening animation does not invalidate a control that fits in the open drawer',()=>{
    const {panel,control}=fixture({animation:350});
    assert.equal(isSizeControlVisible(panel,control),true);
});

test('a control outside the scrollport can be revealed by ordinary scrolling',()=>{
    const {panel,control,content}=fixture({y:800});
    assert.equal(isSizeControlVisible(panel,control),false);
    assert.equal(revealSizeControl(panel,control),true);
    assert.equal(content.scrollTop,244);
});

test('an oversized control cannot be recovered merely by scrolling',()=>{
    const {panel,control}=fixture({height:700});
    assert.equal(revealSizeControl(panel,control),false);
});

test('a drawer wider than the screen cannot hide part of the control offscreen',()=>{
    const {panel,control}=fixture({drawerWidth:900});
    assert.equal(isSizeControlVisible(panel,control),false);
});

test('settings launcher must fit in the viewport to remain accessible at startup',()=>{
    const launcher={ownerDocument:{documentElement:{clientWidth:390,clientHeight:600}},getClientRects:()=>[{}],getBoundingClientRect:()=>({left:340,top:10,right:384,bottom:54,width:44,height:44})};
    assert.equal(isSettingsLauncherVisible(launcher),true);
    launcher.getBoundingClientRect=()=>({left:-500,top:10,right:500,bottom:1000,width:1000,height:990});
    assert.equal(isSettingsLauncherVisible(launcher),false);
});

// Execute the real settings handler against controlled geometry, including
// the previously trapped case where even a one-pixel decrease remains clipped.
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const appSource = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const handlerSource = appSource.slice(appSource.indexOf('function restoreDefaultRootFontSize('), appSource.indexOf('if (rootFontSizeInput) {', appSource.indexOf('function tryRootFontSize(value)')));
function settingsFixture(initial, fits, defaultSize = 16) {
    let applied = initial;
    const calls = [];
    const settings = {rootFontSize:initial};
    const rootFontSizeInput = {value:String(initial)};
    const context = {
        settings, rootFontSizeInput, DEFAULT_SETTINGS:{rootFontSize:defaultSize},
        settingsPanel:{}, rootFontSizeControl:{},
        Theme:{normalizeRootFontSize:(v,f)=>Number.isSafeInteger(v)&&v>0?v:f},
        applyRootFontSize(v) { calls.push(['apply',v]); applied=v; rootFontSizeInput.value=String(v); return v; },
        isSizeControlVisible() { calls.push(['check',applied]); return fits(applied); },
        revealSizeControl() { calls.push(['reveal',applied]); return fits(applied); },
        saveSettings() { calls.push(['save',settings.rootFontSize]); }
    };
    runInNewContext(handlerSource, context);
    return {...context,calls};
}

test('oversized increase applies first then resets and persists the default, never the previous size',()=>{
    const f=settingsFixture(49,v=>v<50);
    f.tryRootFontSize(50);
    assert.deepEqual(f.calls,[['apply',50],['check',50],['apply',16],['reveal',16],['save',16]]);
    assert.equal(f.settings.rootFontSize,16);
    assert.equal(f.rootFontSizeInput.value,'16');
    f.tryRootFontSize(15);
    assert.equal(f.settings.rootFontSize,15);
});

test('decreasing from an already clipped size recovers to default when the candidate is still clipped',()=>{
    const f=settingsFixture(49,v=>v<40);
    f.tryRootFontSize(48);
    assert.deepEqual(f.calls,[['apply',48],['check',48],['apply',16],['reveal',16],['save',16]]);
});

test('direct numeric entry uses geometry, with no fixed maximum',()=>{
    const f=settingsFixture(16,v=>v<80);
    f.tryRootFontSize(70);
    assert.deepEqual(f.calls,[['apply',70],['check',70],['save',70]]);
    f.tryRootFontSize(9999);
    assert.equal(f.settings.rootFontSize,16);
    assert.equal(f.rootFontSizeInput.value,'16');
    assert.deepEqual(f.calls.slice(-5),[['apply',9999],['check',9999],['apply',16],['reveal',16],['save',16]]);
});

test('opening settings at a clipped saved size restores and persists the default',()=>{
    const f=settingsFixture(49,v=>v<40);
    f.recoverRootFontSize(f.settingsPanel);
    assert.deepEqual(f.calls,[['reveal',49],['apply',16],['reveal',16],['save',16]]);
});


test('visibility recovery uses the server default, with emergency 16 if that default is also clipped',()=>{
    const f=settingsFixture(25,v=>v<40,20);
    f.tryRootFontSize(9999);
    assert.equal(f.settings.rootFontSize,20);
    const unsafe=settingsFixture(25,v=>v<40,100);
    unsafe.tryRootFontSize(9999);
    assert.equal(unsafe.settings.rootFontSize,16);
});
