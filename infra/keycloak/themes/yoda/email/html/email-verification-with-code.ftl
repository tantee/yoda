<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaVerifyTitle")}</@layout.title>
<@layout.p>${msg("yodaVerifyCodeIntro")}</@layout.p>
<p style="margin:0 0 20px;font-family:Menlo,Consolas,monospace;font-size:24px;font-weight:bold;letter-spacing:4px;color:#0B2545;">${code}</p>
<@layout.muted>${msg("yodaVerifyIgnore")}</@layout.muted>
</@layout.emailLayout>
