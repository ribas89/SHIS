import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
const app = readFileSync(new URL('../app.js', import.meta.url), 'utf8');
const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
const extract = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

test('server EXIF response replaces browser parsing and stale fields', () => {
    assert.doesNotMatch(app, /parseExif|exif-controller/);
    const context = { currentExifStatus:'reading',currentExifEntries:[],currentExifGps:null,renderExifInfo(){},updatePreprocessControls(){} };
    runInNewContext(extract('function applyExifResponse(', '// The upload response'),context);
    const fields = [{label:'Camera maker',category:'Camera',value:'NIKON'}];
    context.applyExifResponse({status:'found',entries:fields,gps:{latitude:1,longitude:2}});
    assert.equal(context.currentExifStatus,'found'); assert.equal(context.currentExifEntries,fields); assert.equal(context.currentExifGps.latitude,1);
    context.applyExifResponse({status:'none',entries:fields,gps:{latitude:1,longitude:2}});
    assert.equal(context.currentExifStatus,'none'); assert.equal(context.currentExifEntries.length,0); assert.equal(context.currentExifGps,null);
    context.applyExifResponse(null); assert.equal(context.currentExifStatus,'error');
    assert.match(app,/exif: payload\.exif/);
    assert.match(app,/if \(hostedResult\) applyExifResponse\(hostedResult\.exif\);\s*else void loadHostedExif/);
});

test('stale hosted EXIF lookup cannot overwrite a new image', async () => {
    let resolve;
    const pending=new Promise(r=>{resolve=r});const applied=[];
    const context={URLSearchParams,URL,window:{location:{origin:'https://shis.example'}},fetch:()=>pending,exifReadGeneration:1,currentPreviewSource:'https://shis.example/media/a.jpg',applyExifResponse:result=>applied.push(result),console};
    runInNewContext(extract('async function loadHostedExif(', '// Preserve the original bytes'),context);
    const task=context.loadHostedExif(context.currentPreviewSource,1);context.exifReadGeneration=2;context.currentPreviewSource='https://shis.example/media/b.jpg';resolve({ok:true,json:async()=>({status:'found'})});await task;assert.equal(applied.length,0);
});

test('frame picker keeps the full workspace and keeps Select Frame in feedback after extraction', () => {
    const node=()=>({hidden:false,disabled:false,dataset:{},style:{},setAttribute(){},removeAttribute(){},classList:{toggle(){}},querySelectorAll:()=>[]});
    const names=['uploadFeedback','uploadFeedbackText','uploadFeedbackIcon','uploadFeedbackTitle','previewStatusCard','frameFeedbackProgress','frameFeedbackProgressFill','videoFramePicker','gifFramePicker','intakeColumn','fileOperations','dropZone','imageLink','downloadButton','imageControls','imageDataPanel','feedbackSelectFrameBtn','videoSeek','gifSeek','videoFrameControls','gifFrameControls','enginePicker','expiredUtilityPanel','controlRail','mainContent'];
    const c=Object.fromEntries(names.map(name=>[name,node()]));
    Object.assign(c,{activeFrameFeedback:{state:'ready',title:'',message:'Ready'},currentUploadState:'ready',persistentFeedbackError:'',persistentFeedbackNotice:'',setHeaderProgressTask(){},tr:k=>k,currentPreviewSource:'',hostedUrl:null,currentImageUrl:'',currentImageData:null,activeGifFile:{},activeGifDecoder:{frameCount:2},activeVideoFile:null,activeVideoObjectUrl:null,videoPreview:{duration:0},activeFrameSelectionKind:'gif',frameOperationController:null,engineIds:['google'],getVisibleEngineIds:()=>['google'],updateEngineLinks(){},syncExifFeedbackControls(){}});
    runInNewContext(extract('function updateUploadFeedback()', 'function updateImageInfo()'),c);
    c.videoFramePicker.hidden=true;c.gifFramePicker.hidden=false;c.updateUploadFeedback();
    assert.equal(c.controlRail.hidden,true);assert.equal(c.fileOperations.hidden,true);assert.equal(c.feedbackSelectFrameBtn.hidden,false);assert.equal(c.feedbackSelectFrameBtn.disabled,false);
    c.frameOperationController={};c.updateUploadFeedback();assert.equal(c.feedbackSelectFrameBtn.disabled,true);
    c.frameOperationController=null;c.gifFramePicker.hidden=true;c.currentPreviewSource='https://shis.example/media/frame.png';c.hostedUrl=c.currentPreviewSource;c.updateUploadFeedback();
    assert.equal(c.feedbackSelectFrameBtn.hidden,false);assert.equal(c.feedbackSelectFrameBtn.disabled,false);assert.equal(c.fileOperations.hidden,false);assert.equal(c.controlRail.hidden,false);
    c.activeFrameSelectionKind=null;c.activeGifFile=null;c.updateUploadFeedback();assert.equal(c.feedbackSelectFrameBtn.hidden,true);
    const status=html.slice(html.indexOf('id="previewStatusCard"'),html.indexOf('id="videoFrameControls"'));
    assert.match(status,/id="feedbackSelectFrameBtn"/);assert.doesNotMatch(status,/id="selectFrameBtn"/);
    assert.doesNotMatch(html,/id="selectFrameBtn"/);
    assert.match(app,/feedbackSelectFrameBtn\?\.addEventListener\('click', \(\) => \{[\s\S]*?resumeFrameSelection\(\);\s*\}\);/);
});


test('the feedback action dispatches extraction or reopens the picker', async () => {
    let click;
    const calls=[];
    const c={feedbackSelectFrameBtn:{addEventListener(type, fn){click=fn;}}, videoFramePicker:{hidden:false}, gifFramePicker:{hidden:true}, useCurrentVideoFrame:async()=>calls.push('video'),useCurrentGifFrame:async()=>calls.push('gif'),resumeFrameSelection:()=>calls.push('resume')};
    runInNewContext(extract("feedbackSelectFrameBtn?.addEventListener('click'", "gifSeek?.addEventListener('input'"),c);
    click();c.videoFramePicker.hidden=true;c.gifFramePicker.hidden=false;click();c.gifFramePicker.hidden=true;click();
    assert.deepEqual(calls,['video','gif','resume']);
});

test('frame action replaces only the redundant No EXIF badge', () => {
    const controls={hidden:false};
    const c={exifSummary:{closest:()=>controls,childElementCount:1},persistentFeedbackError:'',currentUploadState:'ready',videoFramePicker:{hidden:true},gifFramePicker:{hidden:true},feedbackSelectFrameBtn:{hidden:false},currentExifStatus:'none',currentPreviewSource:'frame.png'};
    runInNewContext(extract('function syncExifFeedbackControls()', 'function renderExifFeedbackControls()'),c);
    c.syncExifFeedbackControls();assert.equal(controls.hidden,true);
    for(const status of ['found','error','reading']) {c.currentExifStatus=status;c.syncExifFeedbackControls();assert.equal(controls.hidden,false);}
    c.currentExifStatus='none';c.feedbackSelectFrameBtn.hidden=true;c.syncExifFeedbackControls();assert.equal(controls.hidden,false);
    c.videoFramePicker.hidden=false;c.syncExifFeedbackControls();assert.equal(controls.hidden,true);
});

test('EXIF inspection errors offer deletion rather than an error-only badge', () => {
    const node = tag => ({tag, children: [], append(...children) {this.children.push(...children);}, replaceChildren(...children){this.children=children;}, setAttribute(){}, addEventListener(type, handler){this.handler=handler;}});
    const summary=node('summary'), actions=[];
    const c={exifSummary:summary, currentPreviewSource:'image.png', currentExifStatus:'found',document:{createElement:node},tr:k=>k,syncExifFeedbackControls(){},preprocessCurrentImage:mode=>actions.push(mode)};
    runInNewContext(extract('function renderExifFeedbackControls()', 'function renderExifInfo()'),c);
    for(const status of ['found','error']) {
        c.currentExifStatus=status;c.renderExifFeedbackControls();
        assert.equal(summary.children.length,1);assert.equal(summary.children[0].id,'deleteExifBtn');
        summary.children[0].handler();
    }
    assert.deepEqual(actions,['strip-metadata','strip-metadata']);
    c.currentExifStatus='none';c.renderExifFeedbackControls();assert.match(summary.children[0].className,/no-exif/);
    c.currentExifStatus='reading';c.renderExifFeedbackControls();assert.match(summary.children[0].className,/exif-pending/);
    c.currentExifStatus='empty';c.renderExifFeedbackControls();assert.equal(summary.children.length,0);
    assert.match(app,/const hostedSource = hostedUrl;/);
    assert.match(app,/requestMediaOperation\('\/api\/strip-exif', \{ source: hostedSource \}\)/);
});

test('disclosure changes only the chevron and expanded state, preserving the title', () => {
    const icon={className:'bi bi-chevron-down accordion-chevron'};
    const attrs={};const content={hidden:true};
    const button={querySelector:selector=>{assert.equal(selector,'.accordion-chevron');return icon;},setAttribute:(key,value)=>attrs[key]=value};
    const c={};runInNewContext(extract('function updatePanelDisclosure(', 'function updatePanelDisclosures()'),c);
    c.updatePanelDisclosure(content,button,true);assert.equal(content.hidden,false);assert.equal(attrs['aria-expanded'],'true');assert.match(icon.className,/bi-chevron-up/);
    c.updatePanelDisclosure(content,button,false);assert.equal(content.hidden,true);assert.equal(attrs['aria-expanded'],'false');assert.match(icon.className,/bi-chevron-down/);
});
