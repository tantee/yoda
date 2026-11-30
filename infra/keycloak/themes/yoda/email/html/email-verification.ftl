<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaVerifyTitle")}</@layout.title>
<@layout.p>${msg("yodaVerifyIntro", realmName)}</@layout.p>
<@layout.button href=link label=msg("yodaVerifyButton")/>
<@layout.muted>${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaVerifyIgnore")}</@layout.muted>
</@layout.emailLayout>
