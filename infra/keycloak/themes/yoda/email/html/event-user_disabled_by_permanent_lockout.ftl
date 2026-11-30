<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventUserDisabledByPermanentLockoutTitle")}</@layout.title>
<@layout.p>${msg("eventUserDisabledByPermanentLockoutYoda", event.date)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
