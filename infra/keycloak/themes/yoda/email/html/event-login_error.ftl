<#import "template.ftl" as layout>
<@layout.emailLayout>
<@layout.title>${msg("eventLoginErrorTitle")}</@layout.title>
<@layout.p>${msg("eventLoginErrorYoda", event.date, event.ipAddress)}</@layout.p>
<@layout.muted>${msg("yodaNotYou")}</@layout.muted>
</@layout.emailLayout>
