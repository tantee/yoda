<#ftl output_format="plainText">
<#import "template.ftl" as layout>
<@layout.textLayout>
${msg("eventUserDisabledByPermanentLockoutYoda", event.date)}

${msg("yodaNotYou")}
</@layout.textLayout>
