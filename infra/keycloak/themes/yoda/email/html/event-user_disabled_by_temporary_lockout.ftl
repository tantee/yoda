<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventUserDisabledByTemporaryLockoutTitle")}</@layout.title>
<@layout.p>${msg("eventUserDisabledByTemporaryLockoutYoda", event.date)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
