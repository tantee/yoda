<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("yodaPasswordResetTitle")}</@layout.title>
<@layout.p>${msg("yodaPasswordResetIntro", realmName)}</@layout.p>
<@layout.button href=link label=msg("yodaPasswordResetButton")/>
<@layout.muted>${msg("yodaLinkExpires", linkExpirationFormatter(linkExpiration))} ${msg("yodaPasswordResetIgnore")}</@layout.muted>
</@layout.emailLayout>
